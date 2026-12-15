# IPL Mega Auction (online)

Pass-and-play IPL auction for 2 to 10 teams. One screen (laptop or TV) runs the auction; every team bids from its own phone by scanning a QR code. Runs free on Cloudflare Workers.

## Deploy with Antigravity (or any terminal)

1. Open this folder in Antigravity.
2. Push it to GitHub (ask the agent: "create a GitHub repo ipl-mega-auction and push this folder").
3. Deploy to Cloudflare, either way:
   - **Terminal:** `npm install` then `npx wrangler login` (sign in to Cloudflare in the browser) then `npx wrangler deploy`.
   - **Dashboard:** Cloudflare dashboard → Workers & Pages → Create → Import a repository → pick the GitHub repo → Deploy. Build command: none. Deploy command: `npx wrangler deploy`.
4. You get an address like `https://ipl-mega-auction.<your-name>.workers.dev`. Open it on the laptop/TV. Phones scan the QR code from any network (Wi-Fi or mobile data).

## How it works

- `public/index.html`: the TV screen; it runs the game and saves it in the browser.
- `public/phone.html`: the phone paddle (served at `/j/ROOM`).
- `src/worker.js`: the Worker plus one Durable Object per room that relays state to phones and bids to the TV over WebSockets. Rooms clean themselves up after 3 days.
- The free plan allows 100,000 requests a day, far more than a few auctions use.

To test locally: `npx wrangler dev`, then open http://localhost:8787.
