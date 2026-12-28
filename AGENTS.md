If you were asked to add or change a page, app or data on the Potluck site (https://zoox101.github.io/potluck/), you don't need this repo. Pages and their data live in the site's database, and you change them through its API with the user's agent key. Follow https://zoox101.github.io/potluck/llms.txt (also at [web/llms.txt](web/llms.txt)) and don't edit, commit or deploy anything here.

This repo is only the site's shell and database schema. Work on it only when explicitly asked to change Potluck itself (the shell, the schema or the scripts).

Before changing Potluck itself, read [CONSTITUTION.md](CONSTITUTION.md). It overrides the README and everything else in this repo. Never change its wording; only humans do.

Publish finished Potluck updates without asking: Will approved this. Run the local tests first, and back up the live database before any migration. Still ask before an update that would permanently delete people's data or show it to more people.
