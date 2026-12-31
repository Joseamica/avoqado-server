-- CreateTable
CREATE TABLE "ReservationDateOverride" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "ranges" JSONB NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReservationDateOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReservationDateOverride_venueId_date_key" ON "ReservationDateOverride"("venueId", "date");

-- AddForeignKey
ALTER TABLE "ReservationDateOverride" ADD CONSTRAINT "ReservationDateOverride_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

