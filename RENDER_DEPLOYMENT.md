# Deploying Griots Books on Render

**Griots Books — Stories. Memory. Legacy.**

---

## Fixing Render Build Failures

If your Render build is failing, it is most commonly caused by a `bun install --frozen-lockfile` mismatch if package versions changed. 

To fix this immediately in your **Render Web Service Settings**:

1. Go to your Render Dashboard -> **Griots-Books-** -> **Settings**.
2. Update **Build Command** to:
   ```bash
   npm install && npm run build
   ```
3. Update **Start Command** to:
   ```bash
   npm start
   ```
4. Under **Environment Variables**, ensure you have:
   - `NODE_ENV` = `production`
5. Click **Save Changes** and then click **Manual Deploy** -> **Deploy latest commit**.

---

## Full Manual Setup Guide

1. **New Web Service** -> Connect repository `Griots-Books-`.
2. **Name:** `griots-books`
3. **Environment:** `Node`
4. **Branch:** `main` (or `feature/publication-discovery-phase1`)
5. **Build Command:** `npm install && npm run build`
6. **Start Command:** `npm start`
7. **Environment Variables:**
   - `NODE_ENV` = `production`
8. Click **Create Web Service**.
