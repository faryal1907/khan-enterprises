# Running a separate instance

One repo, deployed more than once. Each instance has its own database, API and
admin site. Never copy secrets from another instance.

## 1. Database (Supabase)

1. In the new project, open **Connect** and copy the **Session pooler** URL (port 5432).
2. Turn off the **Data API** in the project settings. The app talks to Postgres
   directly and does not need it, and tables created here have no row level security.
3. Create `.env.instance` in the repo root (gitignored):

   ```
   DATABASE_URL=<session pooler URL>
   ADMIN_EMAIL=<login email>
   ADMIN_PASSWORD=<at least 10 characters>
   ADMIN_NAME=<full name>
   ```

4. Run this with the new project's ref (the last part of its dashboard URL):

   ```
   npm run setup:instance --workspace=@khan/prisma -- <project-ref>
   ```

   It creates the tables, chart of accounts and admin. It stops if the URL does
   not match the ref or the database already has data. **Never use `db:seed`**: it
   wipes the database first.

5. Delete `.env.instance` afterwards.

## 2. API (Render web service)

Copy the branch, root directory, build command and start command from the
existing API service. Set the health check path to `/health`.

| Variable | Value |
|---|---|
| `DATABASE_URL` | Session pooler URL with `?sslmode=no-verify` at the end |
| `JWT_SECRET` | New random value, different from every other instance |
| `NODE_ENV` | `production` |
| `ADMIN_URL` | The admin site's address, no trailing slash |
| `ALLOWED_ORIGINS` | Same as `ADMIN_URL` |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Needed for file uploads |

Optional: `SMTP_*` for password reset emails, `FIREBASE_*` for push notifications.
Without SMTP, "forgot password" does not work, so keep the admin password safe.

Free instances share 750 hours per workspace each month. One service kept awake
uses about 744, so keeping two awake suspends **both** until the next month.

## 3. Admin (Vercel project)

Import the same repo with root directory `apps/admin`.

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_API_URL` | `https://<render-service>.onrender.com/api` |

The build fails if this is missing. Set the `NEXT_PUBLIC_FIREBASE_*` values only if
the instance has its own Firebase project.

## 4. First login

Log in and add a "Main" branch. Stock, orders and expenses all need one.

## Schema changes

Every instance's database has to be updated when `schema.prisma` changes.
