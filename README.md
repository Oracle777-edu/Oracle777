# MediLingua

[![Deploy site to GitHub Pages](https://github.com/Oracle777-edu/Oracle777/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Oracle777-edu/Oracle777/actions/workflows/deploy-pages.yml)

**MediLingua is a free study platform for medical students: USMLE-style
questions and medical German with spaced repetition, in Russian.**

Live version: https://oracle777-edu.github.io/Oracle777/

Русская версия описания: [README.ru.md](README.ru.md)

## What it does

- **USMLE practice** — exam-style questions with an explanation for every
  answer, daily study goals, a personal study plan, and progress statistics.
- **Medical German** — vocabulary and phrase flashcards trained with
  spaced repetition, built into the same daily plan.
- **Clinical cases** — complaint → differential diagnosis → treatment →
  prescription practice, including 3D patient presentations presented in
  several languages.
- **Motivation built in** — XP, levels, weekly workload planning, and a
  student leaderboard.
- **Library and reader** — study materials inside the app, with voices
  for listening practice in English and German.

The current live build includes **15,400 USMLE questions** and a set of
**12,800 German flashcards**.

## Who uses this and why it matters

MediLingua is used by Russian-speaking medical students who prepare for
USMLE-style exams and learn medical German at the same time. The live
site reports **more than a hundred registered student profiles**, with new
students registering every week. If this project disappeared, those
students would lose one of the few free tools that combines USMLE
preparation and medical German — with spaced repetition and a daily plan —
in a single place. Most commercial alternatives are paid, English-only,
or cover only one of the two subjects.

## Maintainer activity

This repository is the public production build served via GitHub Pages,
with CI deployment on every update. The project is actively maintained:
the first public build went through daily development with CI checks,
backend migrations, and deployments in December 2026 (127 commits in the
repository history). **Core maintainer: [Oracle777-edu](https://github.com/Oracle777-edu)** —
the maintainer designs and builds the platform, reviews changes, answers
student reports, and ships releases.

## Repository structure

```text
client/, modules/, library/   Web application UI and study modules
shared/                       Shared client logic (sync, notifications)
worker/                       Cloudflare Worker API (student profiles, progress)
ci/                           Automated checks run on every deployment
scripts/                      Maintenance and migration scripts
voices/, audio/               Listening practice assets
female3d/, assets/, media/    3D patient presentations and media
index.html, sw.js             App entry point and service worker
```

## Report a problem

Please use the [Issues](https://github.com/Oracle777-edu/Oracle777/issues)
tab. Include your browser/device, the steps to reproduce the problem, and
what you expected to happen. **Do not attach personal data of students,
screenshots with private information, or any credentials.**

See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

## License

The software code in this repository is licensed under the MIT License —
see [LICENSE](LICENSE). Study content (question banks, texts, books) and
third-party assets (fonts, 3D models, media) retain their own rights and
are **not** covered by the MIT License.
