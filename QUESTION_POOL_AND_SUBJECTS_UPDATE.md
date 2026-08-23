# SkillNova Question Pool + Candidate-Specific Sets

- 30 subject catalogue is preserved.
- Each subject targets a **100-question AI-backed pool**.
- An assessment uses **10 questions** by default.
- The server bootstraps at least 12 questions so the assessment can start, then fills the same subject pool to 100 in the background when `GEMINI_API_KEY` is available.
- Questions are stored in the server question bank and de-duplicated by normalized question text.
- Every attempt gets a fresh session seed, so the pool is shuffled differently for each candidate/attempt.
- The adaptive engine still chooses by difficulty/topic and never repeats an answered question in the same attempt.
- The candidate UI no longer depends on an empty `SAMPLE_QUESTIONS` array; it loads the server question pool first and shows a loading state instead of a blank screen.
- Subject `questionsCount` is set to the 100-question target and subject-level average-score fields are removed.

## `.env`

```env
GEMINI_API_KEY=your_key_here
```

Without a Gemini key, the application can use already-stored questions, but it cannot automatically build the 100-question pool.
