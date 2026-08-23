# SkillNova Role Authentication Fix

## Updated behavior

- Public/student registration always creates a `candidate` account.
- Logging in returns the role stored on that authenticated account.
- The Candidate dashboard cannot be changed into Teacher, Admin, or Institute from the user menu.
- The previous **Switch Role Portal** controls have been removed from the Navbar.
- Teacher/Admin/Institute users must authenticate with their separately provisioned credentials.
- Google sign-in continues to create new Google users as Candidates.

## Important

Role assignment is an account property. It should be managed by the platform administrator/server-side provisioning, not by a client-side role switch.
