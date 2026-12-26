# Catchup

Services like Stripe, Shopify and GitHub tell your app about a payment, an order or a code change by sending it an HTTP request, called an event. If your app is down at that moment, the event can be lost.

Catchup receives those events for you, saves them and delivers them to your apps. When an app is down it holds the events, and delivers them by itself once the app is back.

It is live at [trycatchup.cloud](https://trycatchup.cloud). [ARCHITECTURE.md](ARCHITECTURE.md) explains how it works.

## Try it in two minutes

You don't need a server. Catchup hosts test apps that play the part of yours.

1. Sign up with your own email, or use one of the ready-made logins if you were given one. Open **Test** and press **Set up a test**. This adds three senders and two test apps.
2. Choose 1, 10 or 100 sample events and press **Send**.
3. Switch one test app to **Failing** and send 10 more. The other app still gets its events.
4. Switch it back to **Working**. Within about a minute, everything that was waiting is delivered.

A test app can also be Slow, Too slow or Rate limited.

When an app keeps failing, Catchup emails you. The ready-made logins have no real inbox, so they get no email. Every message still shows on the **Messages** page. To get the emails too, sign up with your own email.

To send your own event, open a sender, copy its receiving URL and run this. It needs no signature.

```sh
curl "<receiving URL>" -H "Content-Type: application/json" -d '{"hello": "world"}'
```

## What is in this repository

| Folder      | What it is                                                 |
| ----------- | ---------------------------------------------------------- |
| `dashboard` | The website you sign in to (Next.js)                       |
| `receiver`  | Saves each event that comes in                             |
| `worker`    | Delivers events and sends emails                           |
| `test-app`  | Plays the part of your server                              |
| `database`  | The Postgres tables, and code that the four programs share |
| `tests`     | Tests of an event's whole path                             |

## Run it on your machine

You need Node 22 (22.18 or later), pnpm, Docker and a [Clerk](https://clerk.com) application for sign-in.

1. Copy `.env.example` to `.env`. Fill in the two Clerk keys, and any value for `RESEND_API_KEY`. Emails only go out with a real one.
2. Install the packages and create the database:

   ```sh
   pnpm install
   docker compose up --detach --wait
   pnpm --filter database run migrate:local
   ```

3. Start each program in its own terminal, then open http://localhost:3000. Keep the worker's two files in this order, so that it uses your local database.

   ```sh
   pnpm --filter dashboard run dev
   pnpm --filter receiver run dev
   pnpm --filter test-app run dev
   node --env-file=.env --env-file=.env.development worker/main.ts
   ```

## Environment variables

For local work, `.env.development` sets everything except the Clerk and Resend keys.

| Name                                | What it is for                                     |
| ----------------------------------- | -------------------------------------------------- |
| `DATABASE_URL`                      | Postgres, for the dashboard, receiver and test app |
| `DIRECT_URL`                        | Postgres, for the worker and migrations            |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Sign-in, public key                                |
| `CLERK_SECRET_KEY`                  | Sign-in, secret key                                |
| `RESEND_API_KEY`                    | Sending emails                                     |
| `RESEND_BASE_URL`                   | Another address for Resend, used by tests          |
| `DASHBOARD_URL`                     | Links in emails                                    |
| `RECEIVER_URL`                      | Start of every receiving URL                       |
| `TEST_APP_URL`                      | Start of every test app's address                  |
| `SEND_TO_PRIVATE_ADDRESSES`         | Reaching apps on your machine. Never set it live   |
| `UV_THREADPOOL_SIZE`                | Live worker only, for faster host name lookups     |
| `ENABLE_EXPERIMENTAL_COREPACK`      | Vercel only, for the right pnpm version            |

## Run the checks

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test                 # needs Docker
pnpm check:vercel-build   # needs Docker
```

## Known problems

- A GitHub event sent while Catchup's receiver or Postgres is down is lost today, because GitHub doesn't send it again. The planned fix is in [PRODUCT.md](PRODUCT.md): a receiver in more than one region, a standby database, and fetching missed events from GitHub's own list.
- Events over 4.5 MB are refused. This is on purpose. It is Vercel's own limit for a request, and it keeps one huge event from filling the database.
- Catchup doesn't check signatures yet. That keeps setup simple, because you don't have to give Catchup each sender's signing secret. It also means anyone who has a receiving URL can send a fake event. The signature is passed on unchanged, so your app can still check it. A production setup should check it at the receiver too.
- The retry times are design choices, not measurements.
