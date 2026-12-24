# Antigravity Bridge (`agy-bridge`) Add-on

Runs **`agy` CLI** and the **`agy-bridge`** HTTP server directly inside Home Assistant OS so **[Antigravity Assist](https://github.com/zubir2k/homeassistant-agy-assist)** works without an external PC or NAS.

## Setup

1. Install and start the **Antigravity Bridge (`agy-bridge`)** add-on.
   - Check the add-on **Log** tab to copy the auto-generated **Bearer Token** (or set `api_token` in **Configuration**).
2. Sign in to `agy` CLI once inside the add-on container (persistent under `/data/.gemini`):
   ```bash
   docker exec -it addon_local_agy_bridge agy
   ```
3. In Home Assistant, add **[Antigravity Assist](https://github.com/zubir2k/homeassistant-agy-assist)** with:
   - **Bridge URL:** `http://homeassistant.local:8766` (or `http://<your-ha-ip>:8766`)
   - **Bearer Token:** your token from step 1
   - **Backend:** `Antigravity CLI (agy -p)`
