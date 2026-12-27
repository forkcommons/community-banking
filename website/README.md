# The landing page

Published at https://forkcommons.github.io/community-banking/

Plain HTML, CSS and a little JavaScript. There is no build step for the page itself. Open `index.html` in a browser to see it.

`.github/workflows/pages.yml` publishes this folder and puts the mock-up (`pnpm build`) under `demo/` when `main` changes.

The pictures in `assets/` show the program with practice data. When a screen changes, take the pictures again with `scripts/pictures.mjs`. Start them below the FDIC sign: a public page must not show a made-up bank as insured.
