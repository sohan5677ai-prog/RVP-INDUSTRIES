# APMC helper

Makes the market committee's primary permit for seed lorries coming in from
outside Andhra Pradesh, for the ERP page **Purchases -> APMC Permit**.

The portal (agrlmktg.ap.gov.in) only answers Indian connections and the ERP
server is abroad, so this runs on the Hyderabad VM next to KNM's `amc-helper`.
It has its own folder, login and service, so neither affects the other. It asks
the ERP for work; nothing connects in to it, so no port needs opening.

## First-time setup

1. Render -> the ERP server -> Environment: add `APMC_HELPER_KEY`, a random
   value of at least 24 characters.
2. Copy this folder to the VM (from the repo root, in PowerShell):

       scp -i <key> -r apmc-helper ubuntu@<ip>:~/

3. On the VM: `cp ~/apmc-helper/.env.example ~/apmc-helper/.env`, then
   `nano ~/apmc-helper/.env` and fill in the same `APMC_HELPER_KEY` and the RVP
   portal mobile and password. Then `chmod 600 ~/apmc-helper/.env`.
4. Start it:

       sudo cp ~/apmc-helper/oracle/apmc-helper.service /etc/systemd/system/
       sudo systemctl enable --now apmc-helper

The page then says "Ready". There is nothing to npm install. Node 22 or newer.

## Everyday

- Log: `tail -f ~/apmc-helper/helper.log`
- After changing the code: copy `src` again, `sudo systemctl restart apmc-helper`
- Run only ONE copy. A portal sign-in on one is not shared with another.
- Tests (pretend portal, never the real one): `npm test`

## What it will not do

- Suppliers inside Andhra Pradesh: those carry a 1% market fee and a payment
  step that has never been recorded. The ERP refuses them.
- Read the CAPTCHA. A person types it on the ERP page.
