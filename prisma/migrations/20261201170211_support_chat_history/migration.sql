-- CreateTable
CREATE TABLE `supportchatturn` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `sessionId` CHAR(36) NOT NULL,
    `requestId` CHAR(36) NOT NULL,
    `question` VARCHAR(500) NOT NULL,
    `answer` TEXT NOT NULL,
    `locale` VARCHAR(5) NOT NULL,
    `responseTopic` VARCHAR(16) NULL,
    `shortcut` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `supportchatturn_sessionId_id_idx`(`sessionId`, `id`),
    UNIQUE INDEX `supportchatturn_sessionId_requestId_key`(`sessionId`, `requestId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
