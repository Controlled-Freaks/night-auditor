# Night Auditor

Night Auditor is an overnight code auditor. Each night it syncs a fork to the day's upstream state, reads SonarQube Cloud findings on new code, ranks them, and has Tirion fix a few in isolated worktrees. An adversarial verifier and the Sonar quality gate decide what merges into a single night bundle PR. It runs as an Omega workflow with a durable tool journal and check-before-act side effects, so a killed process resumes without repeating work, and it ends with a morning report where every claim links to evidence.

Status: in progress

## AI tools used

Claude Code used for planning and review; all project code written by Tirion.
