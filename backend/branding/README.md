# The institution's logo files

Put this installation's official logo files here. Everything in this folder except this README is
ignored by git: the files belong to the institution and are never committed.

Then name them in `backend/.env` (paths relative to `backend/`), for example:

```
INSTITUTION_LOGO_FILE=branding/logo-negative.svg
INSTITUTION_ICON_FILE=branding/symbol.svg
```

- `INSTITUTION_LOGO_FILE`: the full logo, shown in the app's dark blue top bar, so it must be the
  **negative (white) version**.
- `INSTITUTION_ICON_FILE`: the **symbol only** (no text), used as the browser tab icon.

SVG (preferred) or PNG, at most 2 MB each. Use the institution's official logo files from its
visual-identity materials, not copies taken from a PDF or a screenshot. Both settings are optional;
a file that is named must exist and be a real SVG or PNG, or the backend does not start.
See the README, "The institution's logo".
