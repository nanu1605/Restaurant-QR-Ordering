-- GST tax invoices signed with the director's signature image, part 1 (docs/DECISIONS.md SA-113):
-- the image, kept in the database and nowhere else (never in git, never in a bucket). The owner
-- uploads a PNG of the director's handwritten signature in Platform settings, Invoices. Each upload
-- is a new version, never changed or deleted (a document keeps the version it was drawn with for
-- as long as the document is kept: 8 years and more, SA-103), and the one uploaded last is the
-- current one (platform_settings.invoice_signature_image_id). No one reads the table: the settings
-- read the current image through functions that check settings.manage, and the server reads the
-- version a document names to draw it. Part 2 (the next migration) adds the signing mode.

-- ─── A PNG's size ───────────────────────────────────────────────────────────
-- The width and height a PNG's header gives, in pixels: the file starts with the PNG signature
-- and the IHDR chunk, 13 bytes long, which always comes first. Null for anything else. The server
-- checks the whole file before it sends one (src/features/invoices/signature-png.ts: every chunk,
-- the compressed pixels, pdf-lib drawing it); this holds the table to what any writer stores.
create function private.png_size(p_png bytea)
returns bigint[]
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when octet_length(p_png) >= 33
      and substring(p_png from 1 for 16) = '\x89504e470d0a1a0a0000000d49484452'::bytea
    then array[
      get_byte(p_png, 16)::bigint * 16777216 + get_byte(p_png, 17) * 65536
        + get_byte(p_png, 18) * 256 + get_byte(p_png, 19),
      get_byte(p_png, 20)::bigint * 16777216 + get_byte(p_png, 21) * 65536
        + get_byte(p_png, 22) * 256 + get_byte(p_png, 23)
    ]
  end;
$$;

-- ─── The images ─────────────────────────────────────────────────────────────
-- One PNG a version: at most 300 KB (307,200 bytes), 200 to 3,000 pixels wide and 50 to 1,500
-- high, as its header says. Its SHA-256 and size are kept with it; uploaded_by is the team member
-- (no foreign key, as for the documents' created_by). Stored out of line and uncompressed: a PNG
-- is compressed already. Insert-only, as the documents and their files are.
create table public.invoice_signature_images (
  id uuid primary key default gen_random_uuid(),
  bytes bytea not null,
  sha256 text not null generated always as (encode(sha256(bytes), 'hex')) stored,
  byte_size int not null generated always as (octet_length(bytes)) stored,
  width int not null check (width between 200 and 3000),
  height int not null check (height between 50 and 1500),
  uploaded_by uuid,
  uploaded_at timestamptz not null default now(),
  constraint invoice_signature_images_png check (
    octet_length(bytes) <= 307200
    and private.png_size(bytes) is not distinct from array[width, height]::bigint[])
);
alter table public.invoice_signature_images alter column bytes set storage external;

alter table public.invoice_signature_images enable row level security;
revoke all on public.invoice_signature_images from anon, authenticated, service_role;

create trigger invoice_signature_images_insert_only
  before update or delete or truncate on public.invoice_signature_images
  for each statement execute function private.refuse_tax_document_change();

-- The current one: the last uploaded, which documents issued from now on are drawn with.
alter table public.platform_settings
  add column invoice_signature_image_id uuid
    references public.invoice_signature_images (id) on delete restrict;

-- ─── Uploading ──────────────────────────────────────────────────────────────
-- What an image is, as the team's settings and the audit log say it: never its bytes.
create function private.invoice_signature_summary(p_image public.invoice_signature_images)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case when p_image.id is not null then jsonb_build_object(
    'id', p_image.id, 'sha256', p_image.sha256, 'byte_size', p_image.byte_size,
    'width', p_image.width, 'height', p_image.height, 'uploaded_at', p_image.uploaded_at) end;
$$;

-- Stores a PNG (base64) as the current signature image (settings.manage: Admins), checked again
-- here: a PNG by its signature and header (SIGNATURE_IMAGE_INVALID, DETAIL not_png), at most
-- 300 KB (too_large), at least 200 x 50 pixels (too_small) and at most 3,000 x 1,500 (too_big).
-- The current image again changes nothing; anything else is a new version, made current and
-- audited as invoice_signature.uploaded with its SHA-256, size and dimensions, never its bytes.
-- Documents issued before keep theirs.
create function public.platform_upload_invoice_signature(p_png text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_admin private.platform_admin_context := private.require_platform_permission('settings.manage');
  v_bytes bytea;
  v_size bigint[];
  v_current public.invoice_signature_images;
  v_image public.invoice_signature_images;
begin
  begin
    v_bytes := decode(p_png, 'base64');
  exception when others then
    perform private.fail('SIGNATURE_IMAGE_INVALID', 'not_png');
  end;
  v_size := private.png_size(v_bytes);
  if v_size is null then
    perform private.fail('SIGNATURE_IMAGE_INVALID', 'not_png');
  end if;
  if octet_length(v_bytes) > 307200 then
    perform private.fail('SIGNATURE_IMAGE_INVALID', 'too_large');
  end if;
  if v_size[1] < 200 or v_size[2] < 50 then
    perform private.fail('SIGNATURE_IMAGE_INVALID', 'too_small');
  end if;
  if v_size[1] > 3000 or v_size[2] > 1500 then
    perform private.fail('SIGNATURE_IMAGE_INVALID', 'too_big');
  end if;

  -- One upload at a time: the settings row holds the current one.
  perform 1 from public.platform_settings s where s.id = 1 for update;
  select i.* into v_current
  from public.invoice_signature_images i
  join public.platform_settings s on s.invoice_signature_image_id = i.id
  where s.id = 1;
  if v_current.sha256 = encode(sha256(v_bytes), 'hex') then
    return private.invoice_signature_summary(v_current) || jsonb_build_object('stored', false);
  end if;

  insert into public.invoice_signature_images (bytes, width, height, uploaded_by)
  values (v_bytes, v_size[1], v_size[2], v_admin.user_id)
  returning * into v_image;
  update public.platform_settings s set invoice_signature_image_id = v_image.id where s.id = 1;
  perform private.audit_platform(
    v_admin, null, 'invoice_signature.uploaded', 'invoice_signature_image', v_image.id,
    private.invoice_signature_summary(v_current) - 'id' - 'uploaded_at',
    private.invoice_signature_summary(v_image) - 'id' - 'uploaded_at'
  );
  return private.invoice_signature_summary(v_image) || jsonb_build_object('stored', true);
end;
$$;

-- ─── Reading ────────────────────────────────────────────────────────────────
-- The current signature image for the team's settings (settings.manage): its id, SHA-256, size,
-- dimensions and when it was uploaded, and with p_png the PNG itself, base64 (the preview). Null
-- while none is uploaded.
create function public.platform_invoice_signature(p_png boolean default false)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_image public.invoice_signature_images;
begin
  perform private.require_platform_permission('settings.manage');
  select i.* into v_image
  from public.invoice_signature_images i
  join public.platform_settings s on s.invoice_signature_image_id = i.id
  where s.id = 1;
  if v_image.id is null then
    return null;
  end if;
  return private.invoice_signature_summary(v_image)
    || case when p_png then
         jsonb_build_object('png', translate(encode(v_image.bytes, 'base64'), E'\n', ''))
       else '{}'::jsonb end;
end;
$$;

-- One version, as a document names it, with its PNG (base64), for the server drawing that
-- document (the service role only); null for an id no version has.
create function public.invoice_signature_image(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select private.invoice_signature_summary(i)
    || jsonb_build_object('png', translate(encode(i.bytes, 'base64'), E'\n', ''))
  from public.invoice_signature_images i
  where i.id = p_id;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
revoke execute on function private.png_size(bytea) from public, anon, authenticated;
revoke execute on function private.invoice_signature_summary(public.invoice_signature_images)
  from public, anon, authenticated;
revoke execute on function public.platform_upload_invoice_signature(text) from public, anon;
grant execute on function public.platform_upload_invoice_signature(text) to authenticated;
revoke execute on function public.platform_invoice_signature(boolean) from public, anon;
grant execute on function public.platform_invoice_signature(boolean) to authenticated;
revoke execute on function public.invoice_signature_image(uuid) from public, anon, authenticated;
grant execute on function public.invoice_signature_image(uuid) to service_role;
