-- One conversation per exercise within a block.
--
-- A comment belongs to a program_items row, which is one exercise in one
-- session. An exercise that comes back in two sessions of the same block
-- therefore had two separate threads: a correction written under session
-- 1 was nowhere to be seen in session 3, for the client and for the
-- coach alike, who ended up correcting the same thing twice (Maxime,
-- 2026-12-03; 8 exercises were already split this way across 11 active
-- blocks).
--
-- Nothing moves in the data. This returns the rows that share a thread
-- with the given one: the same exercise name (section prefix such as
-- "[WARMUP]" ignored, case and spaces ignored) in the same block. The
-- thread view then reads the comments of all of them together; a new
-- comment is still written on the row it was typed under.
--
-- SECURITY INVOKER: the caller's own policies on program_items and
-- program_weeks decide what comes back, so a client only ever sees rows
-- of their own blocks.

create or replace function public.thread_item_ids(p_item_id uuid)
returns table (id uuid, week_number int, week_title text)
language sql
stable
security invoker
set search_path = public
as $$
  -- Looked up within the item's own block only: the name is normalised
  -- for the rows of that block, not for every exercise ever written.
  with me as (
    select pw.program_id,
           lower(regexp_replace(trim(regexp_replace(coalesce(pi.custom_name, ''), '^\[[^]]+\]\s*', '')), '\s+', ' ', 'g')) as name
      from program_items pi
      join program_weeks pw on pw.id = pi.week_id
     where pi.id = p_item_id
  )
  select pi.id, pw.week_number, pw.title
    from me
    join program_weeks pw on pw.program_id = me.program_id
    join program_items pi on pi.week_id = pw.id
   where me.name <> ''
     and lower(regexp_replace(trim(regexp_replace(coalesce(pi.custom_name, ''), '^\[[^]]+\]\s*', '')), '\s+', ' ', 'g')) = me.name
   order by pw.week_number, pi.order_index;
$$;

grant execute on function public.thread_item_ids(uuid) to authenticated;
