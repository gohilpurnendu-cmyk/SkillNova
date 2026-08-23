# 🚀 SkillNova

### AI-Powered Standardized Assessment & Skill Evaluation Platform

SkillNova is an AI-enabled assessment platform designed to provide **personalized, adaptive, secure, and standardized skill assessments** for students and candidates.

The platform combines **AI-generated questions, rule-based adaptive assessment, online proctoring, automated evaluation, multilingual support, accessibility features, analytics, and performance tracking** into a single system.

---

## 🎯 Problem Statement

Traditional assessment systems often provide the same questions to every candidate, making it difficult to accurately measure individual skill levels.

SkillNova addresses this problem by providing:

- Adaptive question selection
- AI-generated subject-specific questions
- Different question sets for different candidates
- Automated assessment evaluation
- Secure online examination
- Real-time performance tracking
- Student result and assessment history
- Multilingual assessment support
- Accessibility features

---

## ✨ Key Features

### 🧠 AI-Powered Question Generation

SkillNova can generate questions based on:

- Subject
- Topic
- Difficulty level
- Candidate performance
- Assessment requirements

Questions are designed to remain relevant to the selected subject instead of generating unrelated questions.

---

### 📊 Adaptive Assessment Engine

SkillNova dynamically adjusts question difficulty based on the candidate's performance.

| Current Difficulty | Result | Next Difficulty |
|--------------------|--------|-----------------|
| Easy | Correct | Medium |
| Medium | Correct | Hard |
| Hard | Correct | Hard |
| Hard | Wrong | Medium |
| Medium | Wrong | Easy |
| Easy | Wrong | Easy / Remedial |

This allows the assessment to better identify the candidate's actual skill level.

---

### 🎲 Different Questions for Different Users

SkillNova uses question selection and randomization techniques to reduce question repetition.

Different candidates can receive different questions from the same subject and difficulty level.

This helps reduce:

- Question repetition
- Answer sharing
- Predictable question patterns
- Unfair assessment advantages

---

### 🔐 Secure Online Assessment

The platform includes security and proctoring features such as:

- Browser-based assessment
- Timer
- Auto-save answers
- Full-screen monitoring
- Tab-switch detection
- Camera-based proctoring
- Suspicious activity monitoring
- Automatic submission

---

### 🌐 Multilingual Support

SkillNova is designed to support multiple languages:

- 🇬🇧 English
- 🇮🇳 Hindi
- 🇮🇳 Gujarati

This helps make assessments more accessible to candidates from different linguistic backgrounds.

---

### ♿ Accessibility

SkillNova includes accessibility-oriented features such as:

- Text-to-Speech
- Speech-to-Text
- Keyboard navigation
- Large text mode
- High contrast mode
- Dyslexia-friendly interface

---

### 📈 Student Performance Analytics

Candidates can view:

- Overall score
- Accuracy
- Correct / incorrect answers
- Skill level
- Topic-wise performance
- Difficulty-wise performance
- Assessment history
- Performance trends

---

## 👥 User Roles

SkillNova supports role-based access.

### 👨‍💼 Super Admin
- Manage platform
- Manage administrators
- Monitor system activity

### 🛠️ Admin
- Manage subjects
- Manage topics
- Manage questions
- Create assessments
- View analytics

### 👨‍🏫 Assessor
- Create and evaluate assessments
- Monitor candidate performance
- Review results

### 🏫 Institute
- Manage candidates
- Conduct assessments
- Track institute-level performance

### 👨‍🎓 Candidate
- Take assessments
- Answer questions
- View results
- View assessment history
- Track skill development

---

## 🧩 Assessment Types

SkillNova can support multiple assessment formats:

- 📝 Multiple Choice Questions (MCQ)
- ✍️ Descriptive Questions
- 💻 Practical Assessments
- 🎤 Viva / Interview Assessments

---

## 🏗️ System Architecture

```text
                    ┌─────────────────────┐
                    │      SkillNova      │
                    │   Web Application   │
                    └──────────┬──────────┘
                               │
                 ┌─────────────┴─────────────┐
                 │                           │
          ┌──────▼──────┐             ┌──────▼──────┐
          │  Frontend   │             │   Backend   │
          │ React + TS  │             │ Node +      │
          │ Tailwind    │             │ Express     │
          └──────┬──────┘             └──────┬──────┘
                 │                           │
                 │                    ┌──────▼──────┐
                 │                    │ AI Service  │
                 │                    │ Question    │
                 │                    │ Generation  │
                 │                    └──────┬──────┘
                 │                           │
                 │                    ┌──────▼──────┐
                 │                    │  Adaptive   │
                 │                    │   Engine    │
                 │                    └──────┬──────┘
                 │                           │
                 └──────────────┬────────────┘
                                │
                         ┌──────▼──────┐
                         │  PostgreSQL │
                         │   Database  │
                         └─────────────┘
