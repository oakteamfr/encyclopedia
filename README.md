# IT System Handover Encyclopedia

A self-hosted web application to hand over the complete documentation of an information system to a client:
articles (procedures, asset sheets, decisions — the *how* **and** the *why*), equipment inventory, IP plan,
contacts & contracts, a media library for videos and documents, a handover checklist the client acknowledges,
and a printable **Handover Booklet** (Print → Save as PDF).

Passwords are **not** stored here by design — they are handed over separately in a secure digital vault.

## Features

| Area | What it does |
|---|---|
| Documentation | 12 ready-made sections (editable), Markdown editor with live preview, templates (Procedure / Asset sheet / Decision / Note), callouts (`> [!WHY]`, `> [!WARNING]`, `> [!IMPORTANT]`, `> [!TIP]`, `> [!NOTE]`), version history with restore |
| Registers | Inventory, IP plan, Contacts & contracts — sortable, filterable, CSV import (comma or semicolon) and CSV export |
| Media | Drag & drop upload of large videos (up to 8 GB per file by default), stored in **MinIO** (S3 API), video seeking supported, embed in articles with `![Caption](media:12)` |
| Checklist | Pending → Delivered → Acknowledged; client readers can acknowledge items |
| Search | Full-text search across articles, IPs, hostnames, serial numbers, contacts and media |
| Booklet | Cover page, table of contents, all articles, annexes (inventory, IP plan, contacts, media index, checklist) and a signature page |
| Export | ZIP with an offline read-only HTML copy, JSON data, a database copy and all media |
| Security | Accounts with roles (Reader / Editor / Administrator), hashed passwords (scrypt), activity log |

## Installation on a Synology NAS (Container Manager)

1. **Prepare MinIO** (already running on the NAS): in the MinIO console create an access key
   (e.g. `encyclopedia-app`) allowed to read/write the bucket `encyclopedia`. The bucket is created
   automatically at first start if the key is allowed to create buckets; otherwise create it yourself.
2. **Copy this folder** to the NAS, for example `/docker/encyclopedia` (File Station).
3. **Edit `docker-compose.yml`**: admin password, MinIO endpoint (NAS LAN IP + S3 API port, usually `9000`),
   access key and secret key, and the host port if `8080` is taken.
4. **Container Manager → Project → Create**: name `encyclopedia`, path `/docker/encyclopedia`,
   source *Use existing docker-compose.yml*, then **Next → Done**. The image is built on the NAS (1–3 minutes).
5. Open `http://<NAS-IP>:8080`, sign in with the admin account, then **change the password**
   (key icon at the bottom left) and fill in **Settings → General** (client name, handover date, logos, color).

### Recommended: HTTPS with the Synology reverse proxy

Control Panel → Login Portal → Advanced → Reverse Proxy → Create:
source `HTTPS` `docs.client.lan` port `443` → destination `HTTP` `localhost` port `8080`.
Then set `COOKIE_SECURE: "true"` and `TRUST_PROXY: "true"`
in `docker-compose.yml` and rebuild the project.

For uploads of very large videos through the reverse proxy, no extra setting is usually required;
if uploads fail above a certain size, upload directly through `http://<NAS-IP>:8080` on the LAN.

### Without MinIO

Remove (or leave empty) `S3_ENDPOINT`: media files are then stored in `./data/media`.

## Users and roles

| Role | Can |
|---|---|
| Reader | Read everything, play videos, print the booklet, acknowledge checklist items |
| Editor | + write articles, registers, media and checklist items |
| Administrator | + settings, sections, users, activity log, full export |

Typical handover: the provider team works as Editors; the client receives an Administrator account
at the end of the handover and keeps the application.

## Writing tips

- One article = one subject. Use **Decision** articles for the *why*: context, decision, alternatives, consequences.
- Never write a password: use the **Vault** button, which inserts a reference to the vault entry.
- Videos: MP4 (H.264 + AAC) plays in every browser. Upload in the **Media Library**, then **Insert media** in the editor.
- Link inventory items to their documentation article (field *Documentation article*).
- CSV import headers can be the column labels (e.g. `Name;Category;IP address;VLAN`) or the field keys
  (`name,category,ip,vlan`).

## Backup

- Include `./data` (database) **and** the MinIO data folder in a **Hyper Backup** task.
- **Settings → Backup & export** downloads a ZIP with an offline copy readable without any server.

To restore on a new NAS: copy `./data` (or put `data/encyclopedia.db` from an export into `./data/`),
point the project to the same MinIO bucket, and start the project.

## Updating

Replace the `server` and `public` folders, then in Container Manager: Project → *Action* → **Build** and start again.
Data in `./data` and in MinIO is kept.

## Technical notes

- Node.js 24 (Alpine), Express, built-in SQLite (`node:sqlite`) with FTS5 full-text search, AWS SDK v3 for S3/MinIO.
- Data volume: `/data` · Port: `8080` · Health check: `GET /healthz`.
- Environment variables: see `docker-compose.yml`.

## Importing content (bundles)

**Settings → Import content** loads a `.json` bundle, shows a preview (new / updated items), then imports it.
Re-importing an updated bundle updates the same items: articles are matched by section + title (the previous
version stays in the article history), inventory items and networks by name, contacts by company + name,
checklist items by label. Empty fields in a bundle never erase existing values in the registers.

```json
{
  "format": "encyclopedia-bundle", "version": 1,
  "sections": [{ "title": "Servers & Virtualization", "icon": "server", "description": "…" }],
  "articles": [{ "section": "Servers & Virtualization", "title": "SRV-DC01 — Domain controller",
                 "kind": "asset", "summary": "…", "tags": "hyper-v, vm", "content": "Markdown…" }],
  "assets":   [{ "name": "SRV-DC01", "category": "Virtual machine", "ip": "192.168.20.11", "vlan": "20",
                 "article": "SRV-DC01 — Domain controller" }],
  "networks": [{ "name": "Servers", "vlan": "20", "cidr": "192.168.20.0/24", "gateway": "192.168.20.1" }],
  "contacts": [{ "company": "…", "scope": "…" }],
  "checklist": [{ "label": "…", "section": "Servers & Virtualization" }]
}
```

`kind` is one of `procedure`, `asset`, `decision`, `note`. Asset fields: `name, category, role, ip, vlan, mac,
location, manufacturer, model, serial, os, warranty, notes` (+ `article` = title of the article to link).

## Tools

`tools/Get-HyperVInventory.ps1` — read-only Hyper-V inventory (hosts, switches, VMs, vCPU, memory, disks,
network adapters, VLANs, checkpoints, replication, guest OS). Outputs CSV files, an
`Encyclopedia-Inventory.csv` ready for **Inventory → Import CSV**, a Markdown report and a JSON file
that can be turned into a content bundle of server sheets.

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\Get-HyperVInventory.ps1 -ComputerName HV01,HV02
```

`tools/Get-UniFiInventory.ps1` — read-only UniFi (Ubiquiti) inventory from the UniFi Network controller
(UDM / Cloud Gateway / Cloud Key / self-hosted): devices with model, serial, firmware, IP and uplink, every switch
port (profile, native VLAN, PoE, LLDP neighbor), networks/VLANs, Wi-Fi SSIDs, port profiles, port forwards, firewall
rules and static routes. Secrets (Wi-Fi passphrases, VPN/RADIUS keys) are stripped. Outputs CSV files,
`Encyclopedia-Inventory.csv`, `Encyclopedia-IPPlan.csv` and a JSON file for building a content bundle.

```powershell
.\Get-UniFiInventory.ps1 -Controller https://192.168.1.1      # UniFi OS console
.\Get-UniFiInventory.ps1 -Controller https://unifi:8443        # self-hosted Network Application
```
Use a local UniFi account (not a ui.com account, no MFA); a "View Only" admin is enough.

`tools/Get-GLPIInventory.ps1` - read-only export of the GLPI asset inventory through the GLPI REST API:
computers (OS, CPU, RAM, disks, volumes, IP/MAC, antivirus, warranty), monitors, printers, network equipment,
phones and peripherals, with state (in use / in stock...) and location. Optional `-IncludeSoftware`.

```powershell
.\Get-GLPIInventory.ps1 -GlpiUrl https://172.16.1.19 -UserToken <user API token> [-AppToken <app token>]
```
Enable the REST API in GLPI (Setup > General > API) and generate an API token for a read-only user
(My settings > Remote access keys).
