-- AlterTable
ALTER TABLE "mensajes_whatsapp" ADD COLUMN "idExterno" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "mensajes_whatsapp_proyectoId_idExterno_key" ON "mensajes_whatsapp"("proyectoId", "idExterno");

-- CreateTable
CREATE TABLE "config_sistema" (
    "clave" TEXT NOT NULL,
    "valor" JSONB NOT NULL,
    "actualizadoEn" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "config_sistema_pkey" PRIMARY KEY ("clave")
);
