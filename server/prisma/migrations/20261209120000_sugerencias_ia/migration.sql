-- CreateTable
CREATE TABLE "sugerencias_ia" (
    "id" TEXT NOT NULL,
    "proyectoId" TEXT NOT NULL,
    "tipo" TEXT NOT NULL,
    "tareaId" TEXT,
    "titulo" TEXT NOT NULL,
    "detalle" TEXT NOT NULL DEFAULT '',
    "motivo" TEXT NOT NULL DEFAULT '',
    "texto" TEXT,
    "grupo" TEXT,
    "estado" TEXT NOT NULL DEFAULT 'pendiente',
    "creadoEn" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resueltoEn" TIMESTAMP(3),
    "resueltoPor" TEXT,

    CONSTRAINT "sugerencias_ia_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sugerencias_ia_proyectoId_estado_idx" ON "sugerencias_ia"("proyectoId", "estado");

-- AddForeignKey
ALTER TABLE "sugerencias_ia" ADD CONSTRAINT "sugerencias_ia_proyectoId_fkey" FOREIGN KEY ("proyectoId") REFERENCES "proyectos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

