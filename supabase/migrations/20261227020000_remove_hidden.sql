-- No more hidden apps: an app only its owner should see belongs in their "Just me" group.
-- (Will's hidden apps in Ha Family were moved there before this ran.)
update app.guis set visibility = 'default' where visibility = 'hidden';
alter table app.guis drop constraint guis_visibility_check,
  add constraint guis_visibility_check check (visibility in ('starred', 'default'));
