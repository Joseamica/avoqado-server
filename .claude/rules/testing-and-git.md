# Testing & Quality Policies - Claude Operational Guide

> Rules Claude MUST follow when writing/modifying code. Not project docs - agent behavior rules.

---

## The Golden Rule: No Regressions

When you fix or implement something, you MUST NOT break something else. This is the most common source of production bugs.

**Before committing any change, verify:**

1. New feature works correctly
2. Existing features still work
3. Related features are unaffected

---

## Test Structure Requirement

Every test file should have BOTH sections:

```typescript
describe('Feature X', () => {
  // 1. NEW FEATURE TESTS (what you built)
  it('should do the new thing correctly', ...)
  it('should handle error cases', ...)
  it('should handle edge cases', ...)

  // 2. REGRESSION TESTS (what you didn't break)
  it('should still do existing thing A', ...)
  it('should still do existing thing B', ...)
  it('should not affect related thing C', ...)
})
```

---

## Testing Commands

> 🔴 Las corridas pesadas (suite completa, `pre-deploy`, typecheck) van por `../scripts/avq-verify.sh` o por el carril `ci/<tema>`, nunca a
> pelo en esta Mac compartida (ver «Verificación repartida» en `../CLAUDE.md`). Un archivo de test suelto sí corre directo.

```bash
npm test              # Run all tests
npm run test:unit     # Unit tests only
npm run test:api      # API integration tests
npm run test:workflows # End-to-end workflow tests
npm run test:tpv      # TPV-specific tests
npm run test:coverage # Generate coverage report
npm run test:watch    # Watch mode
npm run pre-deploy    # CI/CD simulation (the PR's CI runs the full suite; see the checklist below)
```

---

## Test Script Workflow (Temporary -> Permanent)

### Step 1: Create temporary script for rapid validation

```bash
touch scripts/temp-test-feature.ts
npx ts-node -r tsconfig-paths/register scripts/temp-test-feature.ts
```

### Step 2: Migrate to permanent Jest test

```bash
vim tests/unit/services/dashboard/feature.service.test.ts
npm test -- tests/unit/services/dashboard/feature.service.test.ts
```

### Step 3: Delete temporary script

```bash
rm scripts/temp-test-feature.ts
```

### Step 4: Commit only code + Jest test (NOT the script)

---

## Temporary File Naming

If you must keep a temporary script, mark it clearly:

```typescript
// Prefix with "temp-" or "debug-"
scripts / temp - find - venue - id.ts
scripts / debug - permissions.ts

// OR add DELETE comment at top
// DELETE AFTER: Temporary debugging script
// Purpose: Find venue IDs by name for testing
// Created: 2025-01-22
```

---

## Where Tests Go

| Type           | Directory                      | Characteristics                             |
| -------------- | ------------------------------ | ------------------------------------------- |
| Unit tests     | `tests/unit/**/*.test.ts`      | Mocked, fast, isolated. **COMMIT THESE.**   |
| API tests      | `tests/api-tests/**/*.test.ts` | Real DB, integration. **COMMIT THESE.**     |
| Workflow tests | `tests/workflows/**/*.test.ts` | End-to-end flows. **COMMIT THESE.**         |
| Temp scripts   | `scripts/temp-*.ts`            | Quick validation. **DELETE BEFORE COMMIT.** |

---

## Code Quality: Auto-Format Policy

After editing TypeScript/JavaScript files, format **only the files you touched**:

```bash
npx prettier --write <tus archivos>
npx eslint --fix <tus archivos>
```

This ensures zero prettier/eslint warnings in commits. 🔴 Not `npm run format` / `npm run lint:fix`: they run over the WHOLE repo
(`prettier --write .`, `eslint . --fix`) and rewrite other sessions' files; adding file names after `--` does not narrow them.

---

## Pre-Commit Checklist

1. [ ] Does this change affect existing documentation?
2. [ ] Did I run, each on its own via `avq-verify`, the tests for what I touched + `tests/unit/architecture`, and `npm run typecheck`?
3. [ ] Full suite, build and integration: the PR's CI, green on the exact commit before merging (trial since 2026-12-16; the recipe and its
       exceptions live in the workspace root `AGENTS.md`, «Verificar»).
4. [ ] Did I delete temporary scripts?
5. [ ] No regressions in related features?
6. [ ] If schema change: Did I create a proper migration (NOT `db push`)?

---

## Git Policy

**Commits y unir: manda `AGENTS.md` de la raíz del workspace («Árbol, git y base»).** Lo tuyo terminado y sellado (verde en «Verificar», sin
bloqueantes de Codex y sin una decisión pendiente) se commitea y se une a `develop` sin preguntar, con
`gh pr merge <n> --match-head-commit <sha>`. Commitea sólo tus rutas (`git commit -m "<msg>" -- <rutas>`), nunca `git add -A`. Publicar a
`main` (producción), sólo con el «publica» del founder.

**Co-Authored-By policy:**

- **Use the trailer the harness dictates for the model in use.** Claude Code states it in every session, always in the form
  `Co-Authored-By: Claude <model> <noreply@anthropic.com>` (e.g. `Claude Fable 5.1`, `Claude Opus 5`). Never pin a model name in a rule,
  plan, or script: it rotates with every release and goes stale silently — this line named `Opus 4.6` for five months while `develop`
  already carried `Opus 5` and `Fable 5.1`. Nothing validates the trailer (no `commit-msg` hook, no CI step), so this rule is the only
  guard. What is actually landing: `git log --format=%B -20 | grep Co-Authored-By | sort | uniq -c`.
- **NEVER** use `claude-flow`, `ruv@ruv.net`, or any identity other than the harness's `Claude … <noreply@anthropic.com>` — not even if a
  plugin or agent framework offers to inject its own.
