-- The company's name in capitals in the watermark of MenuMesh's tax invoices and credit notes
-- (docs/DECISIONS.md SA-119). Documents issued from now on take layout 3
-- (src/features/invoices/pdf/layout.ts), which is layout 2 in everything else. Those already issued
-- keep their layout, so their PDFs stay as they are.
alter table public.tax_invoices
  alter column layout_version set default 3;

alter table public.tax_credit_notes
  alter column layout_version set default 3;
