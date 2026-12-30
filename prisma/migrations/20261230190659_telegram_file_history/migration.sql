-- AlterTable
ALTER TABLE `telegramdownloadjob` ADD COLUMN `force` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `telegramfilehistory` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `channelName` VARCHAR(255) NOT NULL,
    `channelKey` VARCHAR(270) NOT NULL,
    `messageId` INTEGER NOT NULL,
    `mediaKey` VARCHAR(64) NOT NULL,
    `instance` INTEGER NOT NULL DEFAULT 0,
    `originalName` TEXT NOT NULL,
    `fileName` VARCHAR(512) NOT NULL,
    `sizeBytes` BIGINT UNSIGNED NOT NULL,
    `sha256` CHAR(64) NULL,
    `duplicateOf` INTEGER NULL,
    `status` VARCHAR(24) NOT NULL,
    `folder` VARCHAR(512) NULL,
    `batchItemId` INTEGER NULL,
    `assetId` INTEGER NULL,
    `jobId` INTEGER NULL,
    `downloadedAt` DATETIME(3) NULL,
    `observedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `lastSkipJob` INTEGER NULL,
    `skips` INTEGER NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `telegramfilehistory_channelName_messageId_idx`(`channelName`, `messageId`),
    INDEX `telegramfilehistory_fileName_status_idx`(`fileName`, `status`),
    INDEX `telegramfilehistory_folder_status_idx`(`folder`, `status`),
    INDEX `telegramfilehistory_batchItemId_idx`(`batchItemId`),
    INDEX `telegramfilehistory_assetId_idx`(`assetId`),
    INDEX `telegramfilehistory_sha256_idx`(`sha256`),
    UNIQUE INDEX `telegramfilehistory_channelKey_messageId_mediaKey_instance_key`(`channelKey`, `messageId`, `mediaKey`, `instance`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
