-- AlterTable
ALTER TABLE `downloadhistory` ADD COLUMN `journeyId` VARCHAR(64) NULL;

-- AlterTable
ALTER TABLE `searchevent` ADD COLUMN `journeyId` VARCHAR(64) NULL,
    ADD COLUMN `sessionId` VARCHAR(64) NULL;
