# SkillNova – Login Isolation & Live AI Questions Fix

## What was fixed
- Login sessions now use `skillnova_auth_token` consistently.
- Removed offline/demo fallbacks from normal sign-in, registration, roll-number login, and Google login. A failed server login can no longer silently log a user into a shared preset account.
- On reload, the app validates the stored token through `/api/auth/me` instead of trusting a stale local user object.
- `/api/auth/me` no longer falls back to the first database user.
- Assessment Player now requests a real Gemini-generated question when an assessment starts and after each answered question, using the newly calibrated EASY/MEDIUM/HARD difficulty.
- If Gemini is temporarily unavailable, the existing question bank is used as a fallback so the assessment can continue.

## AI setup
Create `.env` in the project root:

GEMINI_API_KEY=YOUR_GEMINI_API_KEY

Then run:

npm install
npm run dev

Do not commit `.env` or share your API key.
