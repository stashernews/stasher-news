-- Official AMA events, their hosts and the reminders people set for them.
CREATE TYPE "AmaStatus" AS ENUM ('DRAFT', 'ISSUED', 'CANCELLED');

CREATE TABLE "Ama" (
    "id" SERIAL NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "title" TEXT NOT NULL,
    "status" "AmaStatus" NOT NULL DEFAULT 'DRAFT',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "freeUntil" TIMESTAMP(3) NOT NULL,
    "proofUrl" TEXT,
    "pinOnPost" BOOLEAN NOT NULL DEFAULT true,
    "notifyLive" BOOLEAN NOT NULL DEFAULT true,
    "issuedAt" TIMESTAMP(3),
    "itemId" INTEGER,
    "startingPushedFor" TIMESTAMP(3),
    "livePushedFor" TIMESTAMP(3),

    CONSTRAINT "Ama_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Ama_itemId_key" ON "Ama"("itemId");
CREATE INDEX "Ama_status_startsAt_idx" ON "Ama"("status", "startsAt");

CREATE TABLE "AmaHost" (
    "amaId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AmaHost_pkey" PRIMARY KEY ("amaId", "userId")
);

CREATE INDEX "AmaHost_userId_idx" ON "AmaHost"("userId");

CREATE TABLE "AmaReminder" (
    "amaId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AmaReminder_pkey" PRIMARY KEY ("amaId", "userId")
);

CREATE INDEX "AmaReminder_userId_idx" ON "AmaReminder"("userId");

ALTER TABLE "Ama" ADD CONSTRAINT "Ama_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "Item"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AmaHost" ADD CONSTRAINT "AmaHost_amaId_fkey" FOREIGN KEY ("amaId") REFERENCES "Ama"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AmaHost" ADD CONSTRAINT "AmaHost_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AmaReminder" ADD CONSTRAINT "AmaReminder_amaId_fkey" FOREIGN KEY ("amaId") REFERENCES "Ama"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AmaReminder" ADD CONSTRAINT "AmaReminder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
