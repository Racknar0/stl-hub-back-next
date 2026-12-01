-- AlterTable
ALTER TABLE `supportchatturn` ADD COLUMN `resultData` JSON NULL;

-- AlterTable
ALTER TABLE `usernotification` ADD COLUMN `supportCaseId` INTEGER NULL;

-- CreateTable
CREATE TABLE `supportcase` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `userId` INTEGER NOT NULL,
    `assetId` INTEGER NULL,
    `brokenReportId` INTEGER NULL,
    `category` ENUM('DOWNLOAD', 'BROKEN_LINK', 'ACCOUNT', 'PAYMENT', 'OTHER') NOT NULL,
    `status` ENUM('OPEN', 'IN_PROGRESS', 'RESOLVED') NOT NULL DEFAULT 'OPEN',
    `subject` VARCHAR(140) NOT NULL,
    `requestId` CHAR(36) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `supportcase_brokenReportId_key`(`brokenReportId`),
    INDEX `supportcase_userId_updatedAt_id_idx`(`userId`, `updatedAt`, `id`),
    INDEX `supportcase_status_updatedAt_id_idx`(`status`, `updatedAt`, `id`),
    INDEX `supportcase_assetId_idx`(`assetId`),
    UNIQUE INDEX `supportcase_userId_requestId_key`(`userId`, `requestId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `supportcasemessage` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `caseId` INTEGER NOT NULL,
    `author` ENUM('USER', 'ADMIN') NOT NULL,
    `body` TEXT NOT NULL,
    `requestId` CHAR(36) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `supportcasemessage_caseId_id_idx`(`caseId`, `id`),
    UNIQUE INDEX `supportcasemessage_caseId_author_requestId_key`(`caseId`, `author`, `requestId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `usernotification_supportCaseId_idx` ON `usernotification`(`supportCaseId`);

-- AddForeignKey
ALTER TABLE `usernotification` ADD CONSTRAINT `usernotification_supportCaseId_fkey` FOREIGN KEY (`supportCaseId`) REFERENCES `supportcase`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `supportcase` ADD CONSTRAINT `supportcase_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `supportcase` ADD CONSTRAINT `supportcase_assetId_fkey` FOREIGN KEY (`assetId`) REFERENCES `asset`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `supportcase` ADD CONSTRAINT `supportcase_brokenReportId_fkey` FOREIGN KEY (`brokenReportId`) REFERENCES `brokenreport`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `supportcasemessage` ADD CONSTRAINT `supportcasemessage_caseId_fkey` FOREIGN KEY (`caseId`) REFERENCES `supportcase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
