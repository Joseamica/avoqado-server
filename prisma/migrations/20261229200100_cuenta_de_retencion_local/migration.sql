-- hz:f2a864fc:D1 · la retención local de una factura (cedular, 5 al millar) tiene su propia cuenta en la póliza (216.12).
ALTER TYPE "AccountMovementType" ADD VALUE IF NOT EXISTS 'LOCAL_TAX_WITHHELD';
