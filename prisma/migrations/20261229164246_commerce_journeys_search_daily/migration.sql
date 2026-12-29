-- AlterTable
ALTER TABLE `paymentattempt` ADD COLUMN `intentAssetId` INTEGER NULL,
    ADD COLUMN `journeyId` VARCHAR(64) NULL,
    ADD COLUMN `originAssetId` INTEGER NULL,
    ADD COLUMN `reelId` INTEGER NULL;

-- AlterTable
ALTER TABLE `user` ADD COLUMN `anonId` VARCHAR(64) NULL,
    ADD COLUMN `intentAssetId` INTEGER NULL,
    ADD COLUMN `journeyId` VARCHAR(64) NULL,
    ADD COLUMN `originAssetId` INTEGER NULL,
    ADD COLUMN `reelId` INTEGER NULL,
    ADD COLUMN `sessionId` VARCHAR(64) NULL;

-- CreateTable
CREATE TABLE `commerceevent` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `eventId` VARCHAR(64) NOT NULL,
    `eventName` VARCHAR(40) NOT NULL,
    `userId` INTEGER NULL,
    `anonId` VARCHAR(64) NULL,
    `sessionId` VARCHAR(64) NULL,
    `journeyId` VARCHAR(64) NULL,
    `assetId` INTEGER NULL,
    `originAssetId` INTEGER NULL,
    `intentAssetId` INTEGER NULL,
    `reelId` INTEGER NULL,
    `surface` VARCHAR(32) NULL,
    `position` INTEGER NULL,
    `durationMs` INTEGER NULL,
    `reason` VARCHAR(40) NULL,
    `planId` VARCHAR(32) NULL,
    `amount` DECIMAL(12, 2) NULL,
    `currency` VARCHAR(3) NULL,
    `domain` VARCHAR(80) NULL,
    `occurredAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `commerceevent_eventId_key`(`eventId`),
    INDEX `commerceevent_createdAt_idx`(`createdAt`),
    INDEX `commerceevent_eventName_occurredAt_idx`(`eventName`, `occurredAt`),
    INDEX `commerceevent_assetId_occurredAt_idx`(`assetId`, `occurredAt`),
    INDEX `commerceevent_journeyId_occurredAt_idx`(`journeyId`, `occurredAt`),
    INDEX `commerceevent_userId_occurredAt_idx`(`userId`, `occurredAt`),
    INDEX `commerceevent_anonId_occurredAt_idx`(`anonId`, `occurredAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `searchdaily` (
    `day` DATE NOT NULL,
    `queryNorm` VARCHAR(191) NOT NULL,
    `searches` INTEGER NOT NULL DEFAULT 0,
    `emptyCount` INTEGER NOT NULL DEFAULT 0,
    `clickCount` INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY (`day`, `queryNorm`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
