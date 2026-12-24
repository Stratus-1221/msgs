# Msgs

A web page for reading and sending your Google Messages (SMS and RCS). The page
talks to `server/server.py` on your home server, which runs
[gmcli](https://github.com/fdsouvenir/gmcli) to talk to your phone.

## See it first

Push this folder to a GitHub repo, turn on Pages, open it, and press
**Look around with made-up chats**. No server needed.

Your password, texts and Google login never go in this folder, so the repo can be
public. They live in `~/.config/msgs` and `~/.local/state/gmcli` on the server.

## Set up the server

1. Install gmcli (its README has the download commands), then pair it:

       gmcli auth
       gmcli sync
       gmcli chats list

   If the server has no screen, use the `--devtools-socket` steps in gmcli's README.
   Make sure a group chat and an RCS chat show up in that list before going on.

2. Put this folder at `~/msgs`, pick a password, and start it:

       cd ~/msgs/server
       python3 server.py --set-password
       python3 server.py

   Open http://127.0.0.1:8787 on that machine and sign in. Leave the server address
   blank. The server runs `gmcli sync --follow` itself, so don't run a second one.

3. Reach it from your other devices with Tailscale, which also gives you https:

       tailscale serve --bg 8787

   Open the https address it prints. Don't port-forward this or use Tailscale
   Funnel: anyone who gets in can read your texts and send as you.

4. Keep it running:

       mkdir -p ~/.config/systemd/user
       cp ~/msgs/server/msgs.service ~/.config/systemd/user/
       systemctl --user enable --now msgs
       loginctl enable-linger

## Use the GitHub Pages copy with your real texts (optional)

The Tailscale address already serves the whole site, so you don't need this. If you
want your own subdomain, start the server with that site allowed:

    python3 server.py --origin https://msgs.stratus1221.dev

Then type your Tailscale https address into "Server address" when signing in. The
device still has to be on your tailnet, and the browser may ask to allow local
network access.

## Good to know

- Sending takes a few seconds or more. gmcli's live sync and its send command share
  one login, so the server pauses sync, sends, and starts sync again.
- "Might have sent" means the phone took the text but never confirmed it. Check your
  phone before resending, or they might get it twice.
- If the page says Google signed the server out, run `gmcli auth`. It reconnects by itself.
- gmcli can't start a chat with a new number, send photos, delete messages, or mark
  chats read on your phone, so this can't either yet.
- Forgot the password? Run `--set-password` again. It also signs out every device.

The font is Figtree (SIL Open Font License, see `figtree-LICENSE.txt`).
