# Deployment Guide — Zamorin Café ERP

Production architecture: **Vercel (frontend) → Render (backend API) → MongoDB Atlas (database)**.

This guide walks through deploying the application from scratch. It assumes access to MongoDB Atlas, Render, and Vercel accounts.

---

## Prerequisites

Create accounts on the following platforms:

- **MongoDB Atlas** — https://www.mongodb.com/cloud/atlas
- **Render** — https://render.com
- **Vercel** — https://vercel.com

---

## Step 1: MongoDB Atlas (database)

### 1.1 Create a cluster

1. Log into MongoDB Atlas.
2. Click **Build a Database**.
3. Select the free shared cluster (M0 Sandbox).
4. Choose a cloud provider and region.
5. Click **Create Cluster** and wait for it to be ready.

### 1.2 Create a database user

1. In the left sidebar, click **Database Access**.
2. Click **Add New Database User**.
3. Select **Password** authentication.
4. Create a username and password. Record these — they are required later.
5. Assign the role **Read and write to any database**.
6. Click **Add User**.

### 1.3 Configure network access

1. In the left sidebar, click **Network Access**.
2. Click **Add IP Address**.
3. Select **Allow Access from Anywhere** (`0.0.0.0/0`).
4. Click **Confirm**.

### 1.4 Get the connection string

1. In the left sidebar, click **Databases**.
2. Click **Connect** on the cluster.
3. Choose **Drivers**, then select **Node.js** and the latest version.
4. Copy the connection string:

   ```
   mongodb+srv://<username>:<password>@cluster0.xxxxx.mongodb.net/zamorin_cafe_erp?retryWrites=true&w=majority
   ```

5. Replace `<username>` and `<password>` with the database user created in Step 1.2.
6. Save this string — it will be pasted into Render as `MONGODB_URI`.

---

## Step 2: Render (backend API)

Render hosts the backend service that communicates with MongoDB Atlas.

### 2.1 Create a Redis instance (required first)

The backend will not start without Redis in production.

1. Log into Render.
2. Click **+ New** → **Redis**.
3. Name it `zamorin-redis`.
4. Select the free or smallest paid plan.
5. Click **Create Instance** and wait for it to become available.
6. Copy the **External Connection String** (e.g. `redis://default:...@hostname:port` or `rediss://...`).
7. Save this string — it will be pasted as `REDIS_URL`.

### 2.2 Create the backend web service

1. Click **+ New** → **Web Service**.
2. Connect your GitHub account and select the `ZAMORIN-ERP` repository.
3. Configure the service:

| Field | Value |
|-------|-------|
| Name | `zamorin-cafe-erp-backend` |
| Environment | `Node` |
| Region | Choose one close to your users |
| Branch | `main` |
| Root Directory | `backend` |
| Build Command | `npm ci --only=production` |
| Start Command | `node src/scripts/startProd.js` |
| Health Check Path | `/health/ready` |

4. Under **Advanced**, do not add a disk (document storage uses MongoDB GridFS, not server disk).
5. Click **Create Web Service**.

### 2.3 Add environment variables

On the Render service page, click the **Environment** tab. Add each variable below. Toggle the **Secret** switch for any value marked **[Secret]**.

| Key | Value | Secret? |
|-----|-------|---------|
| `NODE_ENV` | `production` | No |
| `PORT` | `4000` | No |
| `TZ` | `Asia/Kolkata` | No |
| `MONGODB_URI` | Connection string from Step 1.4 | **[Yes]** |
| `REDIS_URL` | Redis connection string from Step 2.1 | **[Yes]** |
| `ALLOWED_ORIGINS` | `https://zamorin-cafe-erp.vercel.app` | No |
| `JWT_ACCESS_SECRET` | 32+ random characters | **[Yes]** |
| `QR_SIGNING_SECRET` | 32+ random characters | **[Yes]** |
| `MFA_ENCRYPTION_KEY` | Exactly 64 hex characters (0-9, a-f) | **[Yes]** |
| `PUBLIC_APP_ORIGIN` | `https://zamorin-cafe-erp.vercel.app` (used in café QR codes) | No |
| `CAFE_ACCESS_PIN_ENCRYPTION_KEY` | (optional) 64 hex characters. Derived from `MFA_ENCRYPTION_KEY` when unset | **[Yes]** |
| `CAFE_ACCESS_PIN_LOOKUP_PEPPER` | (optional) 32+ random characters. Derived from `MFA_ENCRYPTION_KEY` when unset | **[Yes]** |
| `INITIAL_MASTER_EMAIL` | `master@zamorincafe.com` | **[Yes]** |
| `INITIAL_MASTER_PASSWORD` | Strong password, 15+ characters | **[Yes]** |
| `CLOUDINARY_CLOUD_NAME` | (optional) | **[Yes]** |
| `CLOUDINARY_API_KEY` | (optional) | **[Yes]** |
| `CLOUDINARY_API_SECRET` | (optional) | **[Yes]** |
| `WEBAUTHN_RP_NAME` | `Zamorin Cafe ERP` | No |
| `WEBAUTHN_RP_ID` | `zamorin-cafe-erp.vercel.app` | No |
| `WEBAUTHN_ORIGIN` | `https://zamorin-cafe-erp.vercel.app` | No |
| `DOCUMENT_STORAGE_PROVIDER` | `gridfs` | No |
| `DOCUMENT_GRIDFS_BUCKET` | `zamorinDocuments` | No |
| `DOCUMENT_STORAGE_MAX_BYTES` | `15728640` | No |

6. Click **Save Changes**. Render redeploys automatically.

### 2.4 Verify the backend

1. Watch the **Logs** stream on the Render service page until the build completes.
2. Open the service URL (e.g. `https://zamorin-cafe-erp-backend.onrender.com`).
3. Test the health endpoints:

```
https://<your-render-url>/health/live
https://<your-render-url>/health/ready
```

Both should return a JSON response with `"status":"live"` and `"status":"ready"` respectively.

If either returns an error, check the **Logs** tab. The most common causes are a missing or incorrect `REDIS_URL` or `MONGODB_URI`.

---

## Step 3: Vercel (frontend)

Vercel hosts the website served to browsers.

### 3.1 Import the project

1. Log into Vercel.
2. Click **Add New** → **Project**.
3. Import the `ZAMORIN-ERP` repository.
4. Use these settings:

| Field | Value |
|-------|-------|
| Framework Preset | `Other` |
| Build Command | leave blank |
| Output Directory | leave blank |
| Install Command | leave blank |

5. Click **Deploy**.

### 3.2 Add environment variables

1. In the Vercel project dashboard, click **Settings** → **Environment Variables**.
2. Add these variables:

| Key | Value |
|-----|-------|
| `ZAMORIN_API_BASE_URL` | `/api/v1` |
| `ZAMORIN_APP_ORIGIN` | `https://zamorin-cafe-erp.vercel.app` |

3. Click **Save**.
4. Return to **Deployments** and redeploy the latest deployment.

### 3.3 Connect Vercel to Render

The frontend must point at the production Render backend.

1. Open `vercel.json` in the repository.
2. Locate the API proxy route:

   ```json
   "dest": "https://zamorin-cafe-erp-backend.onrender.com/api/$1"
   ```

3. Replace `zamorin-cafe-erp-backend.onrender.com` with the actual Render backend URL from Step 2.4.
4. Commit and push the change to GitHub. Vercel redeploys automatically.

---

## Step 4: Test the deployment

1. Open the Vercel website URL in a browser (e.g. `https://zamorin-cafe-erp.vercel.app`).
2. Append `/?role=master`: `https://zamorin-cafe-erp.vercel.app/?role=master`
3. A login screen should appear.
4. Log in with:

   - **Email:** `master@zamorincafe.com`
   - **Password:** the value set as `INITIAL_MASTER_PASSWORD` in Render
   - **App PIN:** `847291`

A successful login confirms the full chain: **Browser → Vercel → Render → MongoDB Atlas**.

---

## Default access roles

| Role | Email | Purpose |
|------|-------|---------|
| Primary Master | `master@zamorincafe.com` | Full access — setup, users, vendors, reports |
| Owner | Created automatically | Read-only financial oversight |
| Café Admin | Created automatically | Daily café operations |
| Staff | Created automatically | POS checkout, tasks |

The app PIN for all default logins is `847291`.

---

## Troubleshooting

| Problem | Likely cause | Fix |
|---------|--------------|-----|
| Site cannot be reached | Vercel not yet deployed | Wait a few minutes and refresh |
| Site loads but actions error | Vercel cannot reach Render | Verify `vercel.json` points to the correct Render URL |
| `/health/ready` returns error | Redis not connected | Confirm `REDIS_URL` is set in Render Environment |
| `/health/ready` returns error | Database not connected | Confirm `MONGODB_URI` is correct and Atlas allows access from anywhere |
| Render build fails | Incorrect root directory | In Render service settings, confirm **Root Directory** is `backend` |

### Logs

- **Render**: Service page → **Logs** tab.
- **Vercel**: Project → **Deployments** → latest deployment → **View Function Logs**.

---

## Updating the deployment

1. Edit the code locally.
2. Commit and push to the `main` branch on GitHub.
3. Render and Vercel automatically detect the change and redeploy.
4. No manual steps are required.

---

## Out of scope (configure later if needed)

- **Custom domain**: Add in Vercel → Settings → Domains, then update `ALLOWED_ORIGINS` in Render.
- **Email notifications**: Requires SMTP/Gmail configuration (not configured by default).
- **Cloudinary image uploads**: Optional. Without Cloudinary keys, document uploads fall back to MongoDB GridFS.
