# TPV Command System Architecture

## Overview

`Terminal.lastHeartbeat` uses the server contact time, never the device clock. A terminal with a clock ahead or behind must still appear
online and confirm its migration after a successful receipt and a new boot.

Remote command system for TPV terminals. Protocol 2 persists commands without expiry and sends a targeted socket hint. The app recovers
pending commands on connection and safe lifecycle events, without periodic command polling. Execution waits for an idle Home/Activation
window with no financial operation pending; destructive commands keep a durable receipt for the next boot.

Every enqueue path emits a device hint after persistence (after commit for idempotent requests and venue migrations). A replay does not emit
it again. A scheduled command waits for its due time. Deferred migration status checks the intended destination, not the origin stored on
the queued command.

Released legacy clients keep heartbeat delivery and their existing command TTL. The heartbeat diagram and delivery details below describe
that legacy path.

## Flow Diagram

```
Dashboard                  Server                     TPV
   |                         |                         |
   |--POST /command--------->|                         |
   |                         |--Queue in DB (QUEUED)-->|
   |<--correlationId---------|                         |
   |                         |                         |
   |                         |<---Heartbeat (30s)------|
   |                         |---Commands in response->|
   |                         |                         |--Execute locally
   |                         |                         |
   |                         |<---HTTP POST /ack-------|
   |                         |--Update DB (COMPLETED)->|
   |<--Socket.IO broadcast---|                         |
   |                         |                         |
```

## Key Services

### TpvHealthService (`src/services/tpv/tpv-health.service.ts`)

Primary service for terminal health and command management:

| Method                 | Purpose                                           |
| ---------------------- | ------------------------------------------------- |
| `processHeartbeat()`   | Updates terminal status, returns pending commands |
| `sendCommand()`        | Queues command for terminal delivery              |
| `acknowledgeCommand()` | Processes command ACK from terminal               |
| `getPendingCommands()` | Returns QUEUED/SENT commands for delivery         |

### TpvCommandQueueService (`src/services/tpv/command-queue.service.ts`)

Manages command queue lifecycle:

| Method                  | Purpose                     |
| ----------------------- | --------------------------- |
| `queueCommand()`        | Creates command in database |
| `updateCommandStatus()` | Updates command status      |
| `getExpiredCommands()`  | Finds commands past timeout |

### Socket Broadcasts (`src/sockets/sockets.ts`)

Real-time notifications to dashboard:

| Function                             | Purpose                                      |
| ------------------------------------ | -------------------------------------------- |
| `broadcastTpvCommandStatusChanged()` | Notifies dashboard of command result         |
| `broadcastTpvStatusUpdate()`         | Notifies dashboard of terminal status change |

## Database Model

```prisma
model TpvCommandQueue {
  id              String                  @id @default(cuid())
  correlationId   String                  @unique @default(uuid())
  terminalId      String
  commandType     TpvCommandType
  status          TpvCommandStatus
  resultStatus    TpvCommandResultStatus?
  resultMessage   String?
  payload         Json?
  createdAt       DateTime                @default(now())
  updatedAt       DateTime                @updatedAt
  expiresAt       DateTime?
  acknowledgedAt  DateTime?
  terminal        Terminal                @relation(fields: [terminalId], references: [id])
}

enum TpvCommandType {
  LOCK
  UNLOCK
  MAINTENANCE_MODE
  EXIT_MAINTENANCE
  RESTART
  SHUTDOWN
  SYNC_DATA
  REFRESH_MENU
  FORCE_UPDATE
  UPDATE_STATUS
}

enum TpvCommandStatus {
  PENDING
  QUEUED
  SENT
  RECEIVED
  EXECUTING
  COMPLETED
  FAILED
  EXPIRED
}

enum TpvCommandResultStatus {
  SUCCESS
  PARTIAL_SUCCESS
  FAILED
  TIMEOUT
  REJECTED
}
```

## API Endpoints

### Send Command

```
POST /api/v1/dashboard/tpv/:terminalId/command
Body: { command: string, payload?: object }
Response: { correlationId: string, status: string }
```

### Heartbeat (TPV -> Server)

```
POST /api/v1/tpv/heartbeat
Body: { terminalId, status, timestamp, version?, systemInfo? }
Response: { success: true, commands: TpvCommand[] }
```

### Command ACK (TPV -> Server)

```
POST /api/v1/tpv/heartbeat/ack
Body: { commandId, terminalId, status, resultStatus?, resultMessage? }
Response: { success: true }
```

## Status Flow

```
PENDING ─┬─> QUEUED ─┬─> SENT ─┬─> RECEIVED ─> EXECUTING ─┬─> COMPLETED
         │           │         │                          │
         │           │         └─> EXPIRED                └─> FAILED
         │           │
         └───────────┴─> Command created and queued for delivery
```

## Important Design Decisions

### 1. Heartbeat Does NOT Change Terminal Status (2025-12-01)

**Problem Solved:** Race condition between heartbeat and command execution.

**Previous Behavior (BUG):**

```typescript
// Server would reset MAINTENANCE to ACTIVE via heartbeat
if (terminal.status === TerminalStatus.MAINTENANCE) {
  if (status === 'ACTIVE') {
    newStatus = TerminalStatus.ACTIVE // <-- THIS CAUSED THE BUG
  }
}
```

**Current Behavior (FIXED):**

```typescript
// The heartbeat NEVER writes `status` (hz:4c6cc82a:D2). It changes only when a person sets it or a command is acknowledged:
//   MAINTENANCE_MODE -> MAINTENANCE (never from INACTIVE: it cannot even be queued) · EXIT_MAINTENANCE -> ACTIVE (only from MAINTENANCE)
//   REACTIVATE -> ACTIVE · REMOTE_ACTIVATE -> ACTIVE (HTTP ack only, and only if the terminal was never activated)
// «Activar remotamente» (`remote-activate`) no longer queues REMOTE_ACTIVATE (hz:4c6cc82a:D6): an app that was never activated sends
// no heartbeat and pulls no commands, so it never got it. The server activates the row itself and stores the command already COMPLETED;
// the app sees it in `activation-status`, which it asks on start and every 10 s from the activation screen.
// SHUTDOWN does not change it: an INACTIVE terminal cannot sign in, and "offline" comes from its last contact.
```

**Why:** Prevents this race condition:

1. Dashboard sends MAINTENANCE_MODE command
2. TPV heartbeat arrives with `status: ACTIVE` (before command processed)
3. Server resets terminal to ACTIVE (BUG!)
4. TPV processes command, enters maintenance locally
5. Server shows ACTIVE, TPV shows MAINTENANCE (mismatch!)

### 2. Dual ID System (id vs correlationId)

**Design:**

- `id`: Database CUID for internal operations
- `correlationId`: UUID for tracking across systems (Android <-> Server)

**Why:** Android may not know database ID when sending ACK. correlationId is returned in command delivery and used for ACK.

### 3. State Sync on REJECTED Commands (2025-12-01)

**Problem Solved:** Dashboard and TPV can get out of sync (dashboard shows MAINTENANCE, TPV is ACTIVE).

**Solution:** When a command is REJECTED, it means the terminal is in the opposite state. Server syncs accordingly:

| Command            | REJECTED Means                  | Server Syncs To        |
| ------------------ | ------------------------------- | ---------------------- |
| `EXIT_MAINTENANCE` | Terminal NOT in maintenance     | `status = ACTIVE`      |
| `MAINTENANCE_MODE` | Terminal already in maintenance | `status = MAINTENANCE` |
| `LOCK`             | Terminal already locked         | `isLocked = true`      |
| `UNLOCK`           | Terminal not locked             | `isLocked = false`     |

**Example Flow:**

1. Dashboard shows MAINTENANCE (wrong state in DB)
2. User toggles maintenance switch OFF
3. Server sends EXIT_MAINTENANCE
4. TPV responds: REJECTED "Terminal is not in maintenance mode"
5. Server syncs: `Terminal.status = ACTIVE`
6. Dashboard updates to show correct state

### 4. HTTP ACK is Primary (Socket.IO Deprecated)

**Design:** TPV sends ACK via HTTP POST only, not Socket.IO.

**Why:**

- Socket.IO may not be connected (login screen)
- HTTP is always available
- Single source of truth for command status
- Avoids race conditions from dual-path ACKs

### 5. Command Delivery via Heartbeat Response

**Design:** Commands are returned in heartbeat HTTP response body, not pushed via Socket.IO.

**Why:**

- Works even when Socket.IO is disconnected
- Guaranteed delivery (polling pattern)
- Follows Square Terminal API pattern
- Reliable on login screen

### 6. The Socket.IO push goes ONLY to the target terminal (2026-09-07)

**Problem Solved:** `broadcastTpvCommand` emitted `tpv_command` to the WHOLE venue and trusted each device to filter by `terminalId`. On
2026-09-07 a SUPERADMIN sent `FACTORY_RESET` to Testarudo's PAX WHITE (`AVQD-2841653112`) and the NEXGO BLACK (`AVQD-N860W173400`) answered
"Factory reset completed": the client-side filter (`CommandTarget.kt`) only shipped in `nexgo-v2.8.6`, which the fleet does not have. The
only server-side check lived in the ACK — after the wipe.

**Design:**

- `BroadcastingService.broadcastToTerminal(venueId, serial, event, payload)` emits to the venue sockets whose **JWT** carries that
  `terminalSerialNumber` (stamped by the TPV login; the socket auth middleware copies it into `authContext`). A socket whose token has no
  serial only counts if the terminal registry (fed by the client-claimed handshake `terminalId`) maps the target to it — a fallback for
  legacy tokens, never above the JWT.
- **No match ⇒ nobody receives the push.** It never falls back to the venue: the heartbeat is the primary channel and is already per-serial
  (`getPendingCommands`), so the command arrives on the next heartbeat at worst.
- `tpv_command_sent` (informational, consumed by the dashboard) still goes to the venue.
- The ACK ownership guard now throws `ForbiddenError` (403) instead of a bare `Error` (500): a 5xx is _transient_ for the TPV offline queue
  and invited endless retries of an ACK that can never be accepted. Serial comparison is `sameTerminalSerial()` (`utils/terminalSerial.ts`)
  on both paths — with or without `AVQD-`, any case, both directions.

### 7. FACTORY_RESET requires `tpv-factory-reset:execute` at every entry (2026-10-15)

**Problem Solved:** the permission existed (OWNER yes, ADMIN/MANAGER no) but no route asked for it.
`POST /dashboard/tpv/:terminalId/command` (and its `/venues/:venueId/...` twin) only required `tpv:command`, which MANAGER has and ADMIN
covers with `tpv:*`; the org route `POST /dashboard/organizations/:orgId/terminals/:terminalId/command` only required org MEMBERSHIP. The
dashboard hiding the button from non-owners was not a lock (Codex audit, 2026-10-14, finding 1).

**Design:** `src/middlewares/soloElDuenoBorraDeFabrica.middleware.ts`. The route keeps its generic permission; only when the body's command
is `FACTORY_RESET` it also requires `tpv-factory-reset:execute`, evaluated in the TERMINAL's venue with the canonical resolver
(`tienePermisoEnElVenue`: real superadmin, venue role with org-owner fallback, permission set, venue customizations and exclusions — never
by role name, and without the manager-PIN override). 403 `FACTORY_RESET_OWNER_ONLY` with a Spanish message, plus `PERMISSION_DENIED` in
`ActivityLog`. Covered: both venue command routes, `POST /venues/:venueId/tpv-commands` (its `confirmationPin` is never validated, so it is
not a lock), `POST /venues/:venueId/tpv-commands/:commandId/retry` (re-arming a wipe is sending it again). Bulk and scheduled reject
`FACTORY_RESET` in their schemas; the org migration wizard is `requireOrgOwner` and wipes by design; superadmin routes are SUPERADMIN-only.
Tests: `tests/unit/routes/tpv-factory-reset.soloElDueno.routes.test.ts`.

**The ORG command route has its own locks** (same day, round 2): `requireOrgManager` for every command (parity with `/bulk-command`; floor
staff and promoters are out), and `UPDATE_MERCHANT` / `FACTORY_RESET` only for the ORGANIZATION OWNER — the `requireOrgOwner` rule
(`services/access/duenoDeEstaOrganizacion.ts`: active `StaffOrganization` OWNER row of that org, or a real superadmin), so an org owner who
also holds a lower venue role still passes. 403 `ORG_OWNER_REQUIRED` + `PERMISSION_DENIED` stamped with the terminal's venue. Tests:
`tests/unit/routes/organizationDashboard.terminalCommand.routes.test.ts`.

## Key File Locations

```
src/
├── services/tpv/
│   ├── tpv-health.service.ts      # Heartbeat processing, command delivery
│   └── command-queue.service.ts   # Command queue management
├── controllers/tpv/
│   └── heartbeat.tpv.controller.ts # Heartbeat + ACK endpoints
├── controllers/dashboard/
│   └── tpv.dashboard.controller.ts # Dashboard command endpoint
└── sockets/
    └── sockets.ts                  # Socket.IO broadcasts
```

## Dashboard Integration

### TpvId.tsx Loading States (2025-12-01)

Both Lock and Maintenance switches show loading indicators:

```tsx
// Track which command is pending
const [pendingCommand, setPendingCommand] = useState<string | null>(null)

const sendTpvCommand = (command: string) => {
  setPendingCommand(command)
  commandMutation.mutate(
    { command, payload },
    {
      onSettled: () => setPendingCommand(null),
    },
  )
}

// Show spinner instead of icon while pending
{
  pendingCommand === 'MAINTENANCE_MODE' ? <Loader2 className="animate-spin" /> : <Wrench />
}
```

## Debugging

### Check Terminal Status

```sql
SELECT id, serialNumber, status, lastHeartbeat, "isLocked"
FROM "Terminal"
WHERE id = 'xxx';
```

### Check Command History

```sql
SELECT id, correlationId, "commandType", status, "resultStatus",
       "createdAt", "acknowledgedAt"
FROM "TpvCommandQueue"
WHERE "terminalId" = 'xxx'
ORDER BY "createdAt" DESC
LIMIT 20;
```

### Server Logs

```bash
# Watch command flow
tail -f logs/development*.log | grep -E "(command|heartbeat|ACK|MAINTENANCE)"
```

## Common Issues

### 1. Command Not Delivered

- Check terminal lastHeartbeat < 2 minutes ago
- Check command status is QUEUED (not already SENT)
- Verify terminal is sending heartbeats

### 2. ACK Not Received

- Check Android logs for ACK HTTP errors
- Verify correlationId matches
- Check server ACK endpoint is reachable

### 3. Maintenance Mode Resets

- **Fixed 2025-12-01**: Heartbeat no longer overrides MAINTENANCE
- Check for other code paths changing status
- Verify EXIT_MAINTENANCE command isn't being sent

### 4. Dashboard Shows Wrong State

- Check Socket.IO connection
- Verify TanStack Query is invalidating after command
- Check broadcastTpvStatusUpdate is being called

## Socket.IO Events

### Emitted by Server

| Event                | Payload                                           | Trigger              |
| -------------------- | ------------------------------------------------- | -------------------- |
| `tpv:command:status` | `{ terminalId, commandId, status, resultStatus }` | Command ACK received |
| `tpv:status:update`  | `{ terminalId, status, lastHeartbeat }`           | Heartbeat processed  |

### Room Structure

- Dashboard clients join: `venue_{venueId}`
- Status/response events broadcast to the venue room for real-time updates
- `tpv_command` is delivered ONLY to the target terminal's socket (see Decision 6) — never to the venue
