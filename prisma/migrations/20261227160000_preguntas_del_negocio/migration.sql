-- Las preguntas de calificación que agrega el negocio (hz:736a17d8:D1). Sólo agrega: columnas nuevas opcionales o con valor de fábrica
-- (Postgres no reescribe las tablas) y una tabla vacía.
-- Reversión (no se ejecuta): DROP TABLE "ReviewAnswer"; ALTER TABLE "VenueSettings" DROP COLUMN "reviewExtraQuestions";
-- ALTER TABLE "Review" DROP COLUMN "question"; ALTER TABLE "TerminalPaymentRequest" DROP COLUMN "posHandlesReview";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "VenueSettings" ADD COLUMN "reviewExtraQuestions" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Review" ADD COLUMN "question" TEXT;
ALTER TABLE "TerminalPaymentRequest" ADD COLUMN "posHandlesReview" BOOLEAN;

CREATE TABLE "ReviewAnswer" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,

    CONSTRAINT "ReviewAnswer_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ReviewAnswer_reviewId_question_key" ON "ReviewAnswer"("reviewId", "question");

ALTER TABLE "ReviewAnswer" ADD CONSTRAINT "ReviewAnswer_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "Review"("id") ON DELETE CASCADE ON UPDATE CASCADE;
