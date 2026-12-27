-- CreateTable
CREATE TABLE `monthlyexpense` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(80) NOT NULL,
    `recurring` BOOLEAN NOT NULL DEFAULT false,
    `amountOriginal` DECIMAL(14, 2) NOT NULL,
    `currency` VARCHAR(3) NOT NULL DEFAULT 'COP',
    `amountCop` INTEGER NOT NULL,
    `startMonth` CHAR(7) NOT NULL,
    `endMonth` CHAR(7) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `monthlyexpense_startMonth_idx`(`startMonth`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
