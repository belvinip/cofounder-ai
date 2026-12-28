-- Business card photos (private: only the person who scanned the card can see it)
alter table public.scanned_contacts add column if not exists card_image_path text;

insert into storage.buckets (id, name, public) values ('card-scans', 'card-scans', false)
on conflict (id) do nothing;

drop policy if exists "card_scans_upload" on storage.objects;
create policy "card_scans_upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'card-scans' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "card_scans_read" on storage.objects;
create policy "card_scans_read" on storage.objects for select to authenticated
  using (bucket_id = 'card-scans' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "card_scans_remove" on storage.objects;
create policy "card_scans_remove" on storage.objects for delete to authenticated
  using (bucket_id = 'card-scans' and (storage.foldername(name))[1] = auth.uid()::text);
