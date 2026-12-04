-- GST tax invoices, part 6, review fixes (docs/DECISIONS.md SA-108, SA-103). A signed PDF from the
-- PC (or a signing service) is stored as the copy the restaurant receives only if its update adds
-- a signature and leaves the issued document as it was. The checks so far proved "the unsigned
-- PDF plus one signature update"; an update could still redefine the page, paint over it with an
-- annotation or put the signature anywhere. private.signed_pdf_problem now reads the objects the
-- update writes, as src/features/invoices/signed-pdf.ts does:
--   - below the unsigned PDF's /Size, the update writes and lists (its cross-reference table, or a
--     stream's /Index) only the catalogue, the page(s) and the document information, frees
--     nothing but the free list's head, and holds no object stream;
--   - every copy of the page keeps its /Parent, /Contents, /Resources, /MediaBox, /CropBox, /Rotate
--     and /UserUnit, and every copy of the catalogue (the issued one, or a new one the trailer
--     names) its /Pages, /NeedsRendering and /Collection, value for value however the tool writes
--     them out;
--   - every annotation it adds to the page is a signature field's widget drawn inside the
--     signature box, give or take 6 points, or not at all (an invisible signature);
--   - /Contents holds a CMS SignedData, not a placeholder; the dictionary it belongs to, read from
--     the object that holds the gap (nested in a field too), is a signature (/Type /Sig, or no
--     /Type with a PAdES /SubFilter), its /ByteRange the last one;
--   - NUL counts as white space everywhere, and anything but white space after %%EOF is refused.
-- New problems: 'changes_document' and 'signature_box'. Not checked: whether the signature is
-- valid (its CMS data and certificate); scripts an update could add to the widget; which objects
-- a compressed cross-reference stream marks free.
--
-- Also: public.tax_document_pdf asks first whether the caller sees money, so a team member who
-- also owns a restaurant gets that restaurant's unsigned copies to sign; store_signed_tax_document
-- no longer reads a stored signed file's bytes only to compare its SHA-256.

-- ─── Reading PDF objects ────────────────────────────────────────────────────
-- PDF text as encode(bytes, 'escape') writes it (NUL and bytes over 127 as \nnn, a backslash
-- doubled), split into tokens: dictionary and array brackets, hex and literal strings (literal
-- ones nested at most twice, escapes kept), names, numbers and keywords; comments and NUL (white
-- space) left out. Null when anything is neither a token nor white space (an unbalanced bracket
-- or string, say).
create function private.pdf_tokens(p_text text)
returns text[]
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
declare
  -- One character of a literal string: not a bracket or a backslash; a byte written \nnn; or a
  -- backslash (written \\) with what it escapes.
  c_char constant text := '(?:[^()\\]|\\[0-7]{3}|\\\\(?:\\\\|\\[0-7]{3}|[^\\]))';
  v_token text := '(<<|>>|\[|\]|<[0-9A-Fa-f\t\n\f\r ]*>'
    || '|\((?:' || c_char || '|\((?:' || c_char || '|\((?:' || c_char || ')*\))*\))*\)'
    || '|/[^\t\n\f\r ()<>\[\]{}/%\\]*'
    || '|[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)'
    || '|%[^\r\n]*|\\000|[A-Za-z]+)';
begin
  if p_text is null or regexp_replace(p_text, v_token, ' ', 'g') !~ '^[\t\n\f\r ]*$' then
    return null;
  end if;
  return array(
    select t.m[1] from regexp_matches(p_text, v_token, 'g') with ordinality as t(m, i)
    where t.m[1] !~ '^(%|\\000$)'
    order by t.i);
end;
$$;

-- One PDF value (pdf_tokens) as jsonb, for comparing values however a tool writes them out: a
-- dictionary as an object (a key twice: null, as viewers differ on which counts), an array as an
-- array, a name as "/Name" (#xx decoded), a number to the nearest hundredth, a reference as
-- "Rn.g", a literal string as written, a hex string as "<digits>" in lower case, true, false and
-- null as themselves. Null when the text isn't exactly one value.
create function private.pdf_value(p_text text)
returns jsonb
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
declare
  v_tokens text[] := private.pdf_tokens(p_text);
  v_count int := coalesce(cardinality(v_tokens), 0);
  v_i int := 1;
  v_token text;
  v_value jsonb;
  v_open jsonb[] := '{}';   -- the containers open, innermost last
  v_keys text[] := '{}';    -- for each, the key whose value comes next (null: a key comes next)
  v_depth int := 0;
  v_result jsonb;
  v_done boolean := false;
  v_name text;
  v_parts text[];
  v_codes text[];
begin
  if v_tokens is null or v_count > 8000 then
    return null;
  end if;
  while v_i <= v_count loop
    v_token := v_tokens[v_i];
    v_i := v_i + 1;
    -- A dictionary waiting for a key takes a name, or its end.
    if v_depth > 0 and jsonb_typeof(v_open[v_depth]) = 'object' and v_keys[v_depth] is null
       and v_token <> '>>' and left(v_token, 1) <> '/' then
      return null;
    end if;
    if v_token in ('<<', '[') then
      if v_done or v_depth >= 32 then
        return null;
      end if;
      v_depth := v_depth + 1;
      v_open[v_depth] := case v_token when '<<' then '{}'::jsonb else '[]'::jsonb end;
      v_keys[v_depth] := null;
      continue;
    end if;

    if v_token in ('>>', ']') then
      if v_depth = 0 or v_keys[v_depth] is not null
         or jsonb_typeof(v_open[v_depth]) <> (case v_token when '>>' then 'object' else 'array' end) then
        return null;
      end if;
      v_value := v_open[v_depth];
      v_depth := v_depth - 1;
    elsif left(v_token, 1) = '/' then
      v_name := substr(v_token, 2);
      if strpos(v_name, '#') > 0 then
        v_parts := regexp_split_to_array(v_name, '#[0-9A-Fa-f]{2}');
        v_codes := array(
          select lower(t.m[1]) from regexp_matches(v_name, '#([0-9A-Fa-f]{2})', 'g')
            with ordinality as t(m, i)
          order by t.i);
        if '00' = any(v_codes) then
          return null;
        end if;
        v_name := v_parts[1];
        for v_j in 1 .. coalesce(cardinality(v_codes), 0) loop
          v_name := v_name || chr(('x' || v_codes[v_j])::bit(8)::int) || v_parts[v_j + 1];
        end loop;
      end if;
      v_value := to_jsonb('/' || v_name);
    elsif v_token ~ '^[+-]?[0-9.]' then
      if v_token ~ '^[0-9]{1,18}$' and v_i + 1 <= v_count and v_tokens[v_i] ~ '^[0-9]{1,9}$'
         and v_tokens[v_i + 1] = 'R' then
        v_value := to_jsonb('R' || v_token::bigint || '.' || v_tokens[v_i]::int);
        v_i := v_i + 2;
      else
        v_value := to_jsonb(round(v_token::numeric, 2));
      end if;
    elsif left(v_token, 1) = '(' then
      v_value := to_jsonb(v_token);
    elsif left(v_token, 1) = '<' then
      v_value := to_jsonb('<' || lower(regexp_replace(v_token, '[<>\t\n\f\r ]', '', 'g')) || '>');
    elsif v_token in ('true', 'false') then
      v_value := to_jsonb(v_token::boolean);
    elsif v_token = 'null' then
      v_value := 'null'::jsonb;
    else
      return null;
    end if;

    -- Where it goes: the result, an array, a dictionary's next key, or that key's value.
    if v_depth = 0 then
      if v_done then
        return null;
      end if;
      v_result := v_value;
      v_done := true;
    elsif jsonb_typeof(v_open[v_depth]) = 'array' then
      v_open[v_depth] := v_open[v_depth] || jsonb_build_array(v_value);
    elsif v_keys[v_depth] is null then
      v_keys[v_depth] := substr(v_value #>> '{}', 2);
      if v_open[v_depth] ? v_keys[v_depth] then
        return null;
      end if;
    else
      v_open[v_depth] := v_open[v_depth] || jsonb_build_object(v_keys[v_depth], v_value);
      v_keys[v_depth] := null;
    end if;
  end loop;
  return case when v_done and v_depth = 0 then v_result end;
end;
$$;

-- The object number a reference (pdf_value's "Rn.g") names, else null.
create function private.pdf_ref(p_value jsonb)
returns bigint
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case when jsonb_typeof(p_value) = 'string' and p_value #>> '{}' ~ '^R[0-9]{1,18}\.[0-9]+$'
    then split_part(substr(p_value #>> '{}', 2), '.', 1)::bigint end;
$$;

-- The object whose header ("n g obj") starts at byte p_offset of a PDF: its number, generation,
-- value (pdf_value) and whether a stream follows. Null when no header starts there, or the object
-- doesn't end (endobj, or its stream) within 32 KB, the most a catalogue, page or annotation is
-- given (src/features/invoices/signed-pdf.ts MAX_OBJECT).
create function private.pdf_object(p_pdf bytea, p_offset bigint)
returns jsonb
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
declare
  c_header constant text :=
    '^([0-9]{1,10})(?:[\t\n\f\r ]|\\000)+([0-9]{1,5})(?:[\t\n\f\r ]|\\000)+obj(?![A-Za-z0-9])';
  v_text text;
  v_head text[];
  v_from int;
  v_at int;
  v_value jsonb;
begin
  if p_offset is null or p_offset < 0 or p_offset >= octet_length(p_pdf) then
    return null;
  end if;
  v_text := encode(substring(p_pdf from p_offset::int + 1 for 32768), 'escape');
  v_head := regexp_match(v_text, c_header);
  if v_head is null then
    return null;
  end if;
  v_from := regexp_instr(v_text, c_header, 1, 1, 1);
  v_at := regexp_instr(v_text, '(?:^|[^A-Za-z0-9])(endobj|stream)(?![A-Za-z0-9])', v_from, 1, 0,
    '', 1);
  if v_at = 0 then
    return null;
  end if;
  v_value := private.pdf_value(substr(v_text, v_from, v_at - v_from));
  if v_value is null then
    return null;
  end if;
  return jsonb_build_object('num', v_head[1]::bigint, 'gen', v_head[2]::int, 'value', v_value,
    'stream', substr(v_text, v_at, 6) = 'stream');
end;
$$;

-- The cross-reference table at byte p_offset of a PDF ("xref", subsections of 20-byte entries,
-- "trailer" and its dictionary) as {"entries": [[number, offset, generation, in use], ...],
-- "trailer": {...}}; null when it isn't one. Read by byte offsets, so a long table takes as long
-- as its length.
create function private.pdf_xref_table(p_pdf bytea, p_offset bigint)
returns jsonb
language plpgsql
immutable
parallel safe
set search_path = ''
as $$
declare
  v_size bigint := octet_length(p_pdf);
  v_at bigint;
  v_head text[];
  v_entry text;
  v_nums bigint[] := '{}';
  v_offsets bigint[] := '{}';
  v_gens int[] := '{}';
  v_used boolean[] := '{}';
  v_end int;
  v_trailer jsonb;
begin
  if p_offset is null or p_offset < 0 or p_offset + 4 > v_size
     or encode(substring(p_pdf from p_offset::int + 1 for 5), 'escape') !~ '^xref(?![A-Za-z0-9])' then
    return null;
  end if;
  v_at := p_offset + 4;
  loop
    -- White space, NUL included.
    loop
      exit when v_at >= v_size;
      exit when get_byte(p_pdf, v_at::int) not in (0, 9, 10, 12, 13, 32);
      v_at := v_at + 1;
    end loop;
    exit when substring(p_pdf from v_at::int + 1 for 7) = convert_to('trailer', 'UTF8');
    -- A subsection: its first object number and how many entries follow, one line.
    v_head := regexp_match(encode(substring(p_pdf from v_at::int + 1 for 40), 'escape'),
      '^(([0-9]{1,10}) ([0-9]{1,10})[ \t]*(\r\n|\r|\n))');
    if v_head is null or v_head[3]::bigint > 100000 then
      return null;
    end if;
    v_at := v_at + length(v_head[1]);
    for v_k in 0 .. v_head[3]::int - 1 loop
      v_entry := encode(substring(p_pdf from v_at::int + 1 for 20), 'escape');
      if v_entry !~ '^[0-9]{10} [0-9]{5} [fn](\r\n| \r| \n)$' then
        return null;
      end if;
      v_nums := v_nums || (v_head[2]::bigint + v_k);
      v_offsets := v_offsets || left(v_entry, 10)::bigint;
      v_gens := v_gens || substr(v_entry, 12, 5)::int;
      v_used := v_used || (substr(v_entry, 18, 1) = 'n');
      v_at := v_at + 20;
    end loop;
  end loop;
  v_end := position(convert_to('startxref', 'UTF8') in substring(p_pdf from v_at::int + 8));
  if v_end = 0 then
    return null;
  end if;
  v_trailer := private.pdf_value(
    encode(substring(p_pdf from v_at::int + 8 for v_end - 1), 'escape'));
  if jsonb_typeof(v_trailer) is distinct from 'object' then
    return null;
  end if;
  return jsonb_build_object('trailer', v_trailer, 'entries', coalesce((
    select jsonb_agg(jsonb_build_array(e.n, e.o, e.g, e.u) order by e.i)
    from unnest(v_nums, v_offsets, v_gens, v_used) with ordinality as e(n, o, g, u, i)),
    '[]'::jsonb));
end;
$$;

-- The value of object p_num of a PDF, through a cross-reference table pdf_xref_table read (its
-- last in-use entry for the number); null when it isn't there whole, or is a stream.
create function private.pdf_table_object(p_pdf bytea, p_table jsonb, p_num bigint)
returns jsonb
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case when (x.o ->> 'num')::bigint = p_num and not (x.o ->> 'stream')::boolean
    then x.o -> 'value' end
  from (
    select private.pdf_object(p_pdf, (t.e ->> 1)::bigint) as o
    from jsonb_array_elements(p_table -> 'entries') with ordinality as t(e, i)
    where (t.e ->> 0)::bigint = p_num and (t.e ->> 3)::boolean
    order by t.i desc
    limit 1
  ) as x;
$$;

-- Bytes as text a pattern can scan with positions: one character a byte, NUL a space (PDF white
-- space), a backslash or a byte over 127 chr(1) (neither white space, a digit nor a delimiter).
create function private.pdf_scan_text(p_bytes bytea)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select regexp_replace(regexp_replace(regexp_replace(encode(p_bytes, 'escape'),
    '\\\\', chr(1), 'g'), '\\000', ' ', 'g'), '\\[0-7]{3}', chr(1), 'g');
$$;

-- ─── The checks on a signed file ────────────────────────────────────────────
-- private.signed_pdf_problem (20261205101000_tax_document_signing.sql), in the order
-- src/features/invoices/signed-pdf.ts makes them:
--   too_large: over 1.5 MiB; not_pdf: doesn't start %PDF-;
--   not_appended: not the unsigned PDF, byte for byte, with more after it (append mode);
--   no_signature: no /ByteRange in what was appended, or the dictionary holding the signature
--     isn't one (/Type /Sig, or no /Type with /Filter and a PAdES /SubFilter);
--   byte_range: the last /ByteRange isn't [0 a b c] with a after the unsigned PDF and a < b, or
--     isn't the signature dictionary's own;
--   not_to_end: b + c isn't the file's length (an LTV or DSS revision after the signature, or the
--     file cut short);
--   contents: the gap a..b isn't exactly /Contents' hex string holding a CMS SignedData, or no
--     single dictionary in the object holding it has it as /Contents;
--   not_incremental: what was appended doesn't start on a line of its own after %%EOF, or doesn't
--     end with startxref pointing at its cross-reference table or stream, whose /Prev is the
--     unsigned PDF's, then %%EOF and white space;
--   changes_document: the update writes, lists or frees an object of the issued document other
--     than the catalogue, the page and the document information, holds an object stream, changes
--     what the page draws or which pages the catalogue shows, or adds to the page anything but a
--     signature field's widget;
--   signature_box: such a widget is drawn outside the signature box (give or take 6 points).
-- Positions are byte offsets: the update is scanned as pdf_scan_text, its objects read as
-- encode(..., 'escape') text.
create or replace function private.signed_pdf_problem(p_pdf bytea, p_unsigned bytea)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  -- The signature box (src/features/invoices/pdf/layout.ts SIGNATURE_BOX: lower-left x and y,
  -- upper-right x and y, in points from the page's bottom-left corner) and how far past it a
  -- visible signature may reach (SIGNATURE_BOX_MARGIN, src/features/invoices/signing.ts).
  c_box constant numeric[] := array[375, 56, 555, 116];
  c_margin constant numeric := 6;
  -- An object's header, wherever it is written (as a viewer rebuilding a damaged file finds it):
  -- the whole match, what comes before the number, the number.
  c_header constant text :=
    '((^|[^0-9])([0-9]{1,10})[\t\n\f\r ]+[0-9]{1,5}[\t\n\f\r ]+obj)(?![A-Za-z0-9])';
  -- What a name is followed by: white space, a delimiter or the end.
  c_name_end constant text := '(?![^\t\n\f\r ()<>\[\]{}/%])';
  c_page_keys constant text[] :=
    array['Parent', 'Contents', 'Resources', 'MediaBox', 'CropBox', 'Rotate', 'UserUnit'];
  c_catalog_keys constant text[] := array['Pages', 'NeedsRendering', 'Collection'];
  v_size bigint := octet_length(p_pdf);
  v_n bigint := octet_length(p_unsigned);
  v_scan text;
  v_ranges int;
  v_at int;
  v_range text[];
  v_a bigint;
  v_b bigint;
  v_c bigint;
  v_gap text;
  v_from bigint;
  v_prev bigint;
  v_xref bigint;
  v_section jsonb;
  v_trailer jsonb;
  v_base jsonb;
  v_base_size bigint;
  v_base_root bigint;
  v_base_info bigint;
  v_catalog jsonb;
  v_pages jsonb := '{}';
  v_queue jsonb[];
  v_visited int := 0;
  v_node jsonb;
  v_num bigint;
  v_hnums bigint[];
  v_hats bigint[];
  v_hends bigint[];
  v_holder int;
  v_end int;
  v_found int;
  v_sig jsonb;
  v_kept bigint[];
  v_entry jsonb;
  v_index jsonb;
  v_first numeric;
  v_last numeric;
  v_root bigint;
  v_copies int;
  v_object jsonb;
  v_page record;
  v_before bigint[];
  v_list jsonb;
  v_annots bigint[];
  v_annot bigint;
  v_widget jsonb;
  v_parent bigint;
  v_rect numeric[];
  v_outside boolean := false;
begin
  if p_pdf is null or p_unsigned is null then
    return 'not_pdf';
  end if;
  if v_size > 1572864 then
    return 'too_large';
  end if;
  if v_size < 5 or substring(p_pdf from 1 for 5) <> '\x255044462d'::bytea then
    return 'not_pdf';
  end if;
  if v_n = 0 or v_size <= v_n or substring(p_pdf from 1 for v_n::int) <> p_unsigned then
    return 'not_appended';
  end if;
  -- What was appended, a character a byte: position i is byte v_n + i - 1.
  v_scan := private.pdf_scan_text(substring(p_pdf from v_n::int + 1));

  -- The signature's byte range: the last /ByteRange, [0 a b c].
  v_ranges := regexp_count(v_scan, '/ByteRange');
  if v_ranges = 0 then
    return 'no_signature';
  end if;
  v_at := regexp_instr(v_scan, '/ByteRange', 1, v_ranges);
  v_range := regexp_match(substr(v_scan, v_at, 128), '^/ByteRange[\t\n\f\r ]*\[[\t\n\f\r ]*'
    || '([0-9]{1,10})[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+([0-9]{1,10})'
    || '[\t\n\f\r ]*\]');
  if v_range is null then
    return 'byte_range';
  end if;
  v_a := v_range[2]::bigint;
  v_b := v_range[3]::bigint;
  v_c := v_range[4]::bigint;
  if v_range[1]::bigint <> 0 or v_a <= v_n or v_b <= v_a then
    return 'byte_range';
  end if;
  if v_b + v_c <> v_size then
    return 'not_to_end';
  end if;

  -- The gap: /Contents' hex string, holding a CMS SignedData (a DER SEQUENCE, then the content
  -- type signedData, 1.2.840.113549.1.7.2), never zeros or a placeholder.
  v_gap := encode(substring(p_pdf from v_a::int + 1 for (v_b - v_a)::int), 'escape');
  if v_gap !~ '^<[0-9A-Fa-f]+>$'
     or v_gap !~* '^<(3080|3082[0-9a-f]{4}|3083[0-9a-f]{6})06092a864886f70d010702' then
    return 'contents';
  end if;
  v_from := greatest(v_n, v_a - 64);
  if substr(v_scan, (v_from - v_n + 1)::int, (v_a - v_from)::int) !~ '/Contents[\t\n\f\r ]*$' then
    return 'contents';
  end if;

  -- One incremental update: on a line of its own after the unsigned PDF's %%EOF (a comment),
  -- ending with startxref pointing at its cross-reference section, whose /Prev is the unsigned
  -- PDF's, then %%EOF and white space.
  if get_byte(p_unsigned, (v_n - 1)::int) not in (10, 13) and v_scan !~ '^[\t\f ]*[\r\n]' then
    return 'not_incremental';
  end if;
  v_prev := (regexp_match(private.pdf_scan_text(substring(p_unsigned from greatest(1, v_n - 1023)::int)),
    'startxref[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+%%EOF[\t\n\f\r ]*$'))[1]::bigint;
  v_xref := (regexp_match(v_scan,
    'startxref[\t\n\f\r ]+([0-9]{1,10})[\t\n\f\r ]+%%EOF[\t\n\f\r ]*$'))[1]::bigint;
  if v_prev is null or v_xref is null or v_xref <= v_n or v_xref >= v_size then
    return 'not_incremental';
  end if;
  if substr(v_scan, (v_xref - v_n + 1)::int, 4) = 'xref' then
    v_section := private.pdf_xref_table(p_pdf, v_xref);
    v_trailer := v_section -> 'trailer';
  else
    v_node := private.pdf_object(p_pdf, v_xref);
    if (v_node ->> 'stream')::boolean and v_node #>> '{value,Type}' = '/XRef' then
      v_trailer := v_node -> 'value';
    end if;
  end if;
  if jsonb_typeof(v_trailer -> 'Prev') is distinct from 'number'
     or (v_trailer ->> 'Prev')::numeric <> v_prev then
    return 'not_incremental';
  end if;

  -- The unsigned PDF, through its cross-reference table: its /Size, catalogue, document
  -- information and pages (its page tree, at most 64 nodes).
  v_base := private.pdf_xref_table(p_unsigned, v_prev);
  v_base_root := private.pdf_ref(v_base #> '{trailer,Root}');
  v_base_info := private.pdf_ref(v_base #> '{trailer,Info}');
  v_catalog := private.pdf_table_object(p_unsigned, v_base, v_base_root);
  if jsonb_typeof(v_base #> '{trailer,Size}') is distinct from 'number'
     or (v_base #>> '{trailer,Size}')::numeric <> trunc((v_base #>> '{trailer,Size}')::numeric)
     or jsonb_typeof(v_catalog) is distinct from 'object' then
    return 'not_incremental';
  end if;
  v_base_size := (v_base #>> '{trailer,Size}')::numeric;
  v_queue := array[v_catalog -> 'Pages'];
  while cardinality(v_queue) > 0 loop
    v_visited := v_visited + 1;
    v_num := private.pdf_ref(v_queue[1]);
    v_queue := v_queue[2:];
    v_node := case when v_visited <= 64 then private.pdf_table_object(p_unsigned, v_base, v_num) end;
    if jsonb_typeof(v_node) is distinct from 'object' then
      return 'not_incremental';
    end if;
    if v_node ->> 'Type' = '/Pages' then
      if jsonb_typeof(v_node -> 'Kids') is distinct from 'array' then
        return 'not_incremental';
      end if;
      v_queue := v_queue || array(
        select k.v from jsonb_array_elements(v_node -> 'Kids') with ordinality as k(v, i)
        order by k.i);
    else
      v_pages := v_pages || jsonb_build_object(v_num::text, v_node);
    end if;
  end loop;

  -- Every object header in the update, found in one pass: its number, where the number starts
  -- and where its "obj" ends, as byte offsets. A header starts after the text and the headers
  -- before it (the pieces regexp_split_to_array leaves between the matches).
  select coalesce(array_agg(h.num order by h.i), '{}'),
    coalesce(array_agg(v_n + h.start - 1 + h.pre order by h.i), '{}'),
    coalesce(array_agg(v_n + h.start - 1 + h.len order by h.i), '{}')
  into v_hnums, v_hats, v_hends
  from (
    select t.i, t.m[3]::bigint as num, length(t.m[2]) as pre, length(t.m[1]) as len,
      1 + sum(length(p.piece)) over w + sum(length(t.m[1])) over w - length(t.m[1]) as start
    from regexp_matches(v_scan, c_header, 'g') with ordinality as t(m, i)
    join unnest(regexp_split_to_array(v_scan, c_header)) with ordinality as p(piece, i)
      on p.i = t.i
    window w as (order by t.i)
  ) as h;

  -- The dictionary whose /Contents is the gap, read from the object holding the gap (from the
  -- last header before it to the first endobj after it): one, a signature, its /ByteRange the
  -- last one.
  select max(h.i) into v_holder from generate_subscripts(v_hats, 1) as h(i) where v_hats[h.i] < v_a;
  v_end := strpos(substr(v_scan, (v_b - v_n + 1)::int), 'endobj');
  if v_holder is null or v_end = 0 then
    return 'contents';
  end if;
  v_node := private.pdf_value(
    encode(substring(p_pdf from v_hends[v_holder]::int + 1 for (v_a - v_hends[v_holder])::int),
      'escape')
    || v_gap
    || encode(substring(p_pdf from v_b::int + 1 for v_end - 1), 'escape'));
  with recursive walk(v) as (
    select v_node
    union all
    select c.v
    from walk as w, lateral (
      select e.value as v
      from jsonb_each(case when jsonb_typeof(w.v) = 'object' then w.v end) as e
      union all
      select x.value
      from jsonb_array_elements(case when jsonb_typeof(w.v) = 'array' then w.v end) as x
    ) as c
  )
  select count(*), (array_agg(w.v))[1] into v_found, v_sig
  from walk as w
  where jsonb_typeof(w.v) = 'object'
    and w.v -> 'Contents' = to_jsonb('<' || lower(substr(v_gap, 2, length(v_gap) - 2)) || '>');
  if v_node is null or v_found <> 1 then
    return 'contents';
  end if;
  if (case
        when v_sig ? 'Type' then v_sig ->> 'Type' is distinct from '/Sig'
        else left(v_sig ->> 'Filter', 1) is distinct from '/'
          or coalesce(v_sig ->> 'SubFilter', '') not in ('/adbe.pkcs7.detached', '/ETSI.CAdES.detached')
      end) then
    return 'no_signature';
  end if;
  if v_sig -> 'ByteRange' is distinct from jsonb_build_array(0, v_a, v_b, v_c) then
    return 'byte_range';
  end if;

  -- What the update leaves of the issued document. No object stream (objects these checks can't
  -- read), no hybrid file's cross-reference stream.
  if v_scan ~ ('/Type[\t\n\f\r ]*/ObjStm' || c_name_end) or v_scan ~ ('/XRefStm' || c_name_end) then
    return 'changes_document';
  end if;
  -- Below /Size, it writes only the catalogue, the document information and the pages...
  v_kept := array[v_base_root]
    || array(select k::bigint from jsonb_object_keys(v_pages) as k)
    || case when v_base_info is not null then array[v_base_info] else '{}'::bigint[] end;
  if exists (select 1 from unnest(v_hnums) as h where h < v_base_size and h <> all(v_kept)) then
    return 'changes_document';
  end if;
  -- ...and lists only those, each where its header is, freeing none but the list's head.
  if v_section is not null then
    for v_entry in select e from jsonb_array_elements(v_section -> 'entries') as e loop
      v_num := (v_entry ->> 0)::bigint;
      if not (v_entry ->> 3)::boolean then
        if v_num <> 0 then
          return 'changes_document';
        end if;
        continue;
      end if;
      if (v_num < v_base_size and v_num <> all(v_kept)) or (v_entry ->> 1)::bigint >= v_size then
        return 'changes_document';
      end if;
      v_range := regexp_match(
        encode(substring(p_pdf from (v_entry ->> 1)::int + 1 for 40), 'escape'),
        '^([0-9]{1,10})(?:[\t\n\f\r ]|\\000)+([0-9]{1,5})(?:[\t\n\f\r ]|\\000)+obj(?![A-Za-z0-9])');
      if v_range is null or v_range[1]::bigint <> v_num
         or v_range[2]::int <> (v_entry ->> 2)::int then
        return 'changes_document';
      end if;
    end loop;
  else
    -- A cross-reference stream: the objects its /Index lists (by default 0 to its /Size).
    v_index := coalesce(v_trailer -> 'Index', case
      when jsonb_typeof(v_trailer -> 'Size') = 'number'
        then jsonb_build_array(0, v_trailer -> 'Size') end);
    if jsonb_typeof(v_index) is distinct from 'array' or jsonb_array_length(v_index) % 2 <> 0
       or exists (
         select 1 from jsonb_array_elements(v_index) as x
         where jsonb_typeof(x) <> 'number' or (x #>> '{}')::numeric < 0
           or (x #>> '{}')::numeric <> trunc((x #>> '{}')::numeric)) then
      return 'changes_document';
    end if;
    for v_pair in 0 .. jsonb_array_length(v_index) / 2 - 1 loop
      v_first := (v_index ->> (2 * v_pair))::numeric;
      v_last := least(v_first + (v_index ->> (2 * v_pair + 1))::numeric, v_base_size);
      if v_first < v_last and exists (
           select 1 from generate_series(v_first::bigint, v_last::bigint - 1) as l
           where l <> 0 and l <> all(v_kept)) then
        return 'changes_document';
      end if;
    end loop;
  end if;

  -- The catalogue the trailer names (the issued one, or a new one): every copy keeps the pages.
  v_root := private.pdf_ref(v_trailer -> 'Root');
  if v_root is null or (v_root <> v_base_root and v_root < v_base_size) then
    return 'changes_document';
  end if;
  for v_num in select distinct r from unnest(array[v_base_root, v_root]) as r loop
    v_copies := 0;
    for v_h in 1 .. cardinality(v_hnums) loop
      continue when v_hnums[v_h] <> v_num;
      v_object := private.pdf_object(p_pdf, v_hats[v_h]);
      if v_object is null or (v_object ->> 'stream')::boolean
         or jsonb_typeof(v_object -> 'value') <> 'object'
         or exists (
           select 1 from unnest(c_catalog_keys) as k
           where v_object #> array['value', k] is distinct from v_catalog -> k) then
        return 'changes_document';
      end if;
      v_copies := v_copies + 1;
    end loop;
    if v_num <> v_base_root and v_copies = 0 then
      return 'changes_document';
    end if;
  end loop;

  -- Every copy of each page keeps what it draws; every annotation added to it is a signature
  -- field's widget, inside the box or of no size.
  for v_page in select p.key::bigint as num, p.value as dict from jsonb_each(v_pages) as p loop
    v_before := array(
      select private.pdf_ref(x)
      from jsonb_array_elements(case when jsonb_typeof(v_page.dict -> 'Annots') = 'array'
        then v_page.dict -> 'Annots' end) as x);
    for v_h in 1 .. cardinality(v_hnums) loop
      continue when v_hnums[v_h] <> v_page.num;
      v_object := private.pdf_object(p_pdf, v_hats[v_h]);
      if v_object is null or (v_object ->> 'stream')::boolean
         or jsonb_typeof(v_object -> 'value') <> 'object'
         or exists (
           select 1 from unnest(c_page_keys) as k
           where v_object #> array['value', k] is distinct from v_page.dict -> k) then
        return 'changes_document';
      end if;

      -- Its annotations: an array of references, or one written as an object of its own.
      v_list := v_object #> '{value,Annots}';
      if v_list is null then
        v_annots := '{}';
      elsif private.pdf_ref(v_list) is not null then
        v_annots := '{}';
        v_copies := 0;
        for v_j in 1 .. cardinality(v_hnums) loop
          continue when v_hnums[v_j] <> private.pdf_ref(v_list);
          v_node := private.pdf_object(p_pdf, v_hats[v_j]);
          if v_node is null or (v_node ->> 'stream')::boolean
             or jsonb_typeof(v_node -> 'value') <> 'array'
             or exists (
               select 1 from jsonb_array_elements(v_node -> 'value') as x
               where private.pdf_ref(x) is null) then
            return 'changes_document';
          end if;
          v_annots := v_annots
            || array(select private.pdf_ref(x) from jsonb_array_elements(v_node -> 'value') as x);
          v_copies := v_copies + 1;
        end loop;
        if v_copies = 0 then
          return 'changes_document';
        end if;
      elsif jsonb_typeof(v_list) = 'array'
            and not exists (
              select 1 from jsonb_array_elements(v_list) as x where private.pdf_ref(x) is null) then
        v_annots := array(select private.pdf_ref(x) from jsonb_array_elements(v_list) as x);
      else
        return 'changes_document';
      end if;

      foreach v_annot in array v_annots loop
        continue when v_annot = any(v_before);
        v_copies := 0;
        for v_j in 1 .. cardinality(v_hnums) loop
          continue when v_hnums[v_j] <> v_annot;
          v_widget := private.pdf_object(p_pdf, v_hats[v_j]);
          if v_widget is null or (v_widget ->> 'stream')::boolean
             or jsonb_typeof(v_widget -> 'value') <> 'object'
             or v_widget #>> '{value,Subtype}' is distinct from '/Widget' then
            return 'changes_document';
          end if;
          v_copies := v_copies + 1;
          -- A signature field: its /FT, or its parent field's.
          if v_widget #> '{value,FT}' is not null then
            if v_widget #>> '{value,FT}' is distinct from '/Sig' then
              return 'changes_document';
            end if;
          else
            v_parent := private.pdf_ref(v_widget #> '{value,Parent}');
            if v_parent is null or not exists (
                 select 1 from unnest(v_hnums) as h where h = v_parent) then
              return 'changes_document';
            end if;
            for v_k in 1 .. cardinality(v_hnums) loop
              continue when v_hnums[v_k] <> v_parent;
              v_node := private.pdf_object(p_pdf, v_hats[v_k]);
              if v_node is null or (v_node ->> 'stream')::boolean
                 or v_node #>> '{value,FT}' is distinct from '/Sig' then
                return 'changes_document';
              end if;
            end loop;
          end if;
          -- Where it is drawn.
          if jsonb_typeof(v_widget #> '{value,Rect}') is distinct from 'array'
             or jsonb_array_length(v_widget #> '{value,Rect}') <> 4
             or exists (
               select 1 from jsonb_array_elements(v_widget #> '{value,Rect}') as x
               where jsonb_typeof(x) <> 'number') then
            return 'changes_document';
          end if;
          v_rect := array(
            select (x.v #>> '{}')::numeric
            from jsonb_array_elements(v_widget #> '{value,Rect}') with ordinality as x(v, i)
            order by x.i);
          if v_rect[1] <> v_rect[3] and v_rect[2] <> v_rect[4]
             and (least(v_rect[1], v_rect[3]) < c_box[1] - c_margin
               or least(v_rect[2], v_rect[4]) < c_box[2] - c_margin
               or greatest(v_rect[1], v_rect[3]) > c_box[3] + c_margin
               or greatest(v_rect[2], v_rect[4]) > c_box[4] + c_margin) then
            v_outside := true;
          end if;
        end loop;
        if v_copies = 0 then
          return 'changes_document';
        end if;
      end loop;
    end loop;
  end loop;
  if v_outside then
    return 'signature_box';
  end if;
  return null;
end;
$$;

-- ─── Reading a file ─────────────────────────────────────────────────────────
-- public.tax_document_pdf (20261205100900_tax_document_files_emails.sql): the server and the team
-- members who see money are asked about first, so one who also owns a restaurant gets either copy
-- of its documents (the unsigned one to sign among them), as any money.view member does. The rest
-- is unchanged.
create or replace function public.tax_document_pdf(p_kind text, p_id uuid, p_variant text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_restaurant_id uuid;
  v_signing text;
  v_number text;
  v_deliverable text;
  v_team boolean;
  v_file public.tax_document_files;
begin
  if p_kind is not null and p_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  if p_variant is not null and p_variant not in ('unsigned', 'signed') then
    perform private.fail('INVALID_INPUT', 'variant');
  end if;
  if coalesce(p_kind, 'invoice') = 'invoice' then
    select 'invoice', i.restaurant_id, i.signing_mode, i.number
      into v_kind, v_restaurant_id, v_signing, v_number
    from public.tax_invoices i where i.id = p_id;
  end if;
  if v_number is null and coalesce(p_kind, 'credit_note') = 'credit_note' then
    select 'credit_note', c.restaurant_id, c.signing_mode, c.number
      into v_kind, v_restaurant_id, v_signing, v_number
    from public.tax_credit_notes c where c.id = p_id;
  end if;
  if v_number is null then
    return null;
  end if;
  v_deliverable := private.tax_document_deliverable(v_signing);

  -- Who asks: the server or a team member who sees money, else the restaurant's owner.
  if (select auth.uid()) is null or public.platform_can('money.view') then
    v_team := true;
  elsif v_restaurant_id in (select private.my_restaurant_ids('{owner}'::public.member_role[])) then
    v_team := false;
    if coalesce(p_variant, v_deliverable) <> v_deliverable then
      return null;
    end if;
  else
    return null;
  end if;

  select * into v_file
  from public.tax_document_files f
  where f.variant = coalesce(p_variant, v_deliverable)
    and (f.invoice_id = p_id or f.credit_note_id = p_id);
  -- The team's default while the signed copy is being made: the unsigned one.
  if v_file.id is null and v_team and p_variant is null and v_deliverable <> 'unsigned' then
    select * into v_file
    from public.tax_document_files f
    where f.variant = 'unsigned'
      and (f.invoice_id = p_id or f.credit_note_id = p_id);
  end if;
  if v_file.id is null then
    return null;
  end if;
  return jsonb_build_object(
    'kind', v_kind,
    'id', p_id,
    'number', v_number,
    'variant', v_file.variant,
    'deliverable', v_file.variant = v_deliverable,
    'sha256', v_file.sha256,
    'pdf', translate(encode(v_file.bytes, 'base64'), E'\n', '')
  );
end;
$$;

-- ─── Storing the signed copy ────────────────────────────────────────────────
-- public.store_signed_tax_document (20261205101000_tax_document_signing.sql): a signed copy stored
-- already is looked at only for its id and SHA-256, not read whole. The rest is unchanged.
create or replace function public.store_signed_tax_document(p_kind text, p_id uuid, p_pdf text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_server boolean := (select auth.uid()) is null;
  v_admin private.platform_admin_context;
  v_bytes bytea;
  v_restaurant_id uuid;
  v_signing text;
  v_number text;
  v_unsigned public.tax_document_files;
  v_file_id uuid;
  v_file_sha256 text;
  v_problem text;
  v_queued boolean;
begin
  if not v_server then
    v_admin := private.require_platform_permission('money.record');
  end if;
  if p_kind is null or p_kind not in ('invoice', 'credit_note') then
    perform private.fail('INVALID_INPUT', 'kind');
  end if;
  begin
    v_bytes := decode(p_pdf, 'base64');
  exception when others then
    perform private.fail('INVALID_INPUT', 'pdf');
  end;
  if v_bytes is null then
    perform private.fail('INVALID_INPUT', 'pdf');
  end if;

  if p_kind = 'invoice' then
    select i.restaurant_id, i.signing_mode, i.number into v_restaurant_id, v_signing, v_number
    from public.tax_invoices i where i.id = p_id;
  else
    select c.restaurant_id, c.signing_mode, c.number into v_restaurant_id, v_signing, v_number
    from public.tax_credit_notes c where c.id = p_id;
  end if;
  if v_number is null then
    perform private.fail('NOT_FOUND', p_kind);
  end if;
  -- The PC's signatures for documents signed pc_batch; a service's, through the server, for
  -- those signed remote; none for those that aren't signed.
  if v_signing is distinct from (case when v_server then 'remote' else 'pc_batch' end) then
    perform private.fail('SIGNING_MODE_MISMATCH', v_signing);
  end if;

  select f.id, f.sha256 into v_file_id, v_file_sha256
  from public.tax_document_files f
  where f.variant = 'signed' and (f.invoice_id = p_id or f.credit_note_id = p_id);
  if v_file_id is not null then
    if v_file_sha256 <> encode(sha256(v_bytes), 'hex') then
      perform private.fail('TAX_DOCUMENT_ALREADY_SIGNED', v_number);
    end if;
    return jsonb_build_object('kind', p_kind, 'id', p_id, 'number', v_number, 'stored', false,
      'sha256', v_file_sha256, 'email_queued', false);
  end if;
  select * into v_unsigned
  from public.tax_document_files f
  where f.variant = 'unsigned' and (f.invoice_id = p_id or f.credit_note_id = p_id);
  if v_unsigned.id is null then
    perform private.fail('UNSIGNED_PDF_MISSING', v_number);
  end if;
  v_problem := private.signed_pdf_problem(v_bytes, v_unsigned.bytes);
  if v_problem is not null then
    perform private.fail('SIGNED_PDF_INVALID', v_problem);
  end if;

  -- The first signed copy stored stays; one stored at the same time waits for it, then compares.
  insert into public.tax_document_files (invoice_id, credit_note_id, variant, bytes, created_by)
  values (
    case when p_kind = 'invoice' then p_id end,
    case when p_kind = 'credit_note' then p_id end,
    'signed', v_bytes, v_admin.user_id
  )
  on conflict do nothing
  returning id, sha256 into v_file_id, v_file_sha256;
  if v_file_id is null then
    select f.id, f.sha256 into v_file_id, v_file_sha256
    from public.tax_document_files f
    where f.variant = 'signed' and (f.invoice_id = p_id or f.credit_note_id = p_id);
    if v_file_sha256 is distinct from encode(sha256(v_bytes), 'hex') then
      perform private.fail('TAX_DOCUMENT_ALREADY_SIGNED', v_number);
    end if;
    return jsonb_build_object('kind', p_kind, 'id', p_id, 'number', v_number, 'stored', false,
      'sha256', v_file_sha256, 'email_queued', false);
  end if;

  insert into public.tax_document_emails (restaurant_id, invoice_id, credit_note_id, next_attempt_at)
  values (
    v_restaurant_id,
    case when p_kind = 'invoice' then p_id end,
    case when p_kind = 'credit_note' then p_id end,
    now()
  )
  on conflict do nothing;
  v_queued := found;

  if v_server then
    perform private.write_audit(
      v_restaurant_id, 'system', null, null, 'Signing service', 'tax_document.signed',
      case p_kind when 'invoice' then 'tax_invoice' else 'tax_credit_note' end, p_id, null,
      jsonb_build_object('kind', p_kind, 'number', v_number, 'signing_mode', v_signing,
        'sha256', v_file_sha256, 'unsigned_sha256', v_unsigned.sha256,
        'size', octet_length(v_bytes), 'email_queued', v_queued)
    );
  else
    perform private.audit_platform(
      v_admin, v_restaurant_id, 'tax_document.signed',
      case p_kind when 'invoice' then 'tax_invoice' else 'tax_credit_note' end, p_id, null,
      jsonb_build_object('kind', p_kind, 'number', v_number, 'signing_mode', v_signing,
        'sha256', v_file_sha256, 'unsigned_sha256', v_unsigned.sha256,
        'size', octet_length(v_bytes), 'email_queued', v_queued)
    );
  end if;
  return jsonb_build_object('kind', p_kind, 'id', p_id, 'number', v_number, 'stored', true,
    'sha256', v_file_sha256, 'email_queued', v_queued);
end;
$$;

-- ─── Grants ─────────────────────────────────────────────────────────────────
-- The readers are the database's own (no one calls them through the API); the two public
-- functions keep the grants 20261205100900 and 20261205101000 gave them.
revoke execute on function private.pdf_tokens(text) from public, anon, authenticated;
revoke execute on function private.pdf_value(text) from public, anon, authenticated;
revoke execute on function private.pdf_ref(jsonb) from public, anon, authenticated;
revoke execute on function private.pdf_object(bytea, bigint) from public, anon, authenticated;
revoke execute on function private.pdf_xref_table(bytea, bigint) from public, anon, authenticated;
revoke execute on function private.pdf_table_object(bytea, jsonb, bigint)
  from public, anon, authenticated;
revoke execute on function private.pdf_scan_text(bytea) from public, anon, authenticated;
