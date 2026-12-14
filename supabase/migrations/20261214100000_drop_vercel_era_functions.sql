-- The four functions kept for Vercel's older deployments are dropped (docs/DECISIONS.md VPS-25,
-- VPS-121, VPS-166). The restartable jobs replaced them, and they stayed for the builds from before
-- those jobs that Vercel could still serve (Skew Protection, 7 days): restaurant_export_finish,
-- replaced by the export jobs (20261108100000_export_jobs.sql); menu_hindi_names_claim and
-- menu_set_hindi_names, by the Hindi-name leases (20261108100100_hindi_names_lease.sql); and
-- announcement_emails_due, by the announcement email jobs
-- (20261108100200_announcement_email_jobs.sql). The server runs one deployment per environment, so
-- no older build calls them any more, and no code, other function, view or policy uses them. No
-- data changes here.

drop function public.restaurant_export_finish(uuid, bigint);
drop function public.menu_hindi_names_claim(uuid, int);
drop function public.menu_set_hindi_names(jsonb);
drop function public.announcement_emails_due(timestamptz);
