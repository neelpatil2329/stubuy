# StuBuy

A local second-hand marketplace with email and password accounts, photo listings, and search.

## Run locally

Install Node.js 24 or newer. From this directory, run:

```powershell
node server.mjs
```

Open http://127.0.0.1:3000 in your browser. To try the first flow, create an account, post an item, then use a private browser window to create a second account and find the item.

The SQLite database is created automatically in `.data/retrade.sqlite`. Accounts and listings persist across restarts on this computer.

## Marketplace preview

Browse as a guest. Create an account using an email address or phone number and
a password of at least eight characters. Email and phone ownership verification
is pending. SQLite stores account records, sessions, and listings with a college,
category, and up to four photos. Existing preview accounts require registration
with a password. Earlier browser listings stay in that browser.

Cart, checkout, and inbox still use browser-local preview state. Checkout does
not collect a payment.

## Cloud order emails

Apply the registration and seller acceptance migration before enabling the mail
worker. In the ignored local .env file, set SUPABASE_SERVICE_ROLE_KEY (the
legacy service_role JWT), BREVO_API_KEY (a Brevo API key), and
STUBUY_SENDER_EMAIL (a verified Brevo sender). Restart the server. The worker
processes queued order emails while the server runs. Existing pending orders
start at seller confirmation. Delivery retries after a five-minute lease.

## Registration SMS

SMS verification is off by default. To enable it, create a Twilio Verify service and configure the three TWILIO settings from
.env.example in the ignored .env file. Keep the existing Supabase service role
credential configured. Apply the SMS registration migration, set STUBUY_REQUIRE_SMS=true, and restart StuBuy.
Existing accounts must confirm their phone before using registration-gated
actions. SMS confirmation does not change their email sign-in. A restart clears
in-progress SMS checks, so request a fresh code after restarting.


## Razorpay Test Mode

Set RAZORPAY_KEY_ID to your rzp_test_ key ID and RAZORPAY_KEY_SECRET to its
secret in the ignored .env file. Apply the test payments migration and restart.
SMS verification is independent and can stay off. Once an accepted paid-price
order enters Razorpay checkout, it must be resolved through the payment flow.
Refunds and hosted-checkout cancellation still need integration.

## Razorpay test webhooks

Set RAZORPAY_WEBHOOK_SECRET in the server environment to the secret used when
creating the Test Mode webhook in Razorpay. Configure a public HTTPS endpoint
ending in /api/webhooks/razorpay and subscribe to payment_link.paid,
refund.processed, and refund.failed. The localhost preview cannot receive
Razorpay deliveries directly. The existing order checks remain available during
staging setup. Keep the Razorpay API keys in Test Mode.

## Hosted staging

Connect a private Git repository containing this project to a Render Blueprint.
The included render.yaml provisions a Node.js staging service. Enter the
Supabase, Brevo and Razorpay Test Mode settings in Render's environment settings.
Choose a separate random RAZORPAY_WEBHOOK_SECRET and use the same value in
Razorpay Test Mode. Render supplies the HTTPS origin, so Razorpay checkout
returns to the hosted Orders page. Local SQLite is disabled on hosted instances.

Once the service is reachable, register its /api/webhooks/razorpay URL in
Razorpay Test Mode and test with the buyer's browser closed. The free staging
instance sleeps when idle, which can delay webhook processing and order email
delivery. Use an always-on service before relying on timely delivery.

## Production data separation

The existing StuBuy Supabase project is for staging. Create a separate Supabase
project for production. Start with an empty database and photo bucket so staging
accounts, orders, and uploads never enter production. Apply the SQL migrations
in filename order, skipping 20261115000600_sms_registration.sql while phone
verification is paused. Configure production Auth email templates and SMTP
separately before accepting signups.

Create a separate hosted service with STUBUY_ENVIRONMENT=production, its own
HTTPS STUBUY_PUBLIC_ORIGIN, and the new project's SUPABASE_URL,
SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SERVICE_ROLE_KEY. Set up separate admin
and email settings. Leave Razorpay credentials and payout simulation disabled
until live payment support is ready.

## Google and Apple sign-in

The sign-in dialog shows Google and Apple when each provider is enabled in
the connected Supabase project's Authentication provider settings.
Configure each environment's providers independently.

For Google, create a Web application OAuth client in Google Cloud, register
`https://<project-ref>.supabase.co/auth/v1/callback` as its authorized redirect
URI, and save its client ID and secret in Supabase's Google provider settings.
For Apple, configure Sign in with Apple in an Apple Developer account with a
Services ID, signing key, and the same Supabase callback URL. Save the Services
ID and generated client secret in Supabase's Apple provider settings. Apple's
web OAuth secret must be renewed at least every six months.

In Supabase Authentication URL Configuration, allow the app callback URL
`https://stubuy-production.onrender.com/api/cloud-auth/oauth/callback` and its
state query parameter. A redirect allow-list entry ending in
`/api/cloud-auth/oauth/callback?state=*` accommodates the random state value.
Use the corresponding staging or local origin for those environments.
Set the Site URL to that environment's app origin.

The server exchanges the authorization code using PKCE and creates the existing
HTTP-only StuBuy session cookies. Users return to their profile to complete
registration. Test both a new account and an existing email account after
provider configuration and deployment, including cancelled sign-in.

Provider setup references are available in the
[Supabase Google guide](https://supabase.com/docs/guides/auth/social-sign-in/auth-google)
and [Supabase Apple guide](https://supabase.com/docs/guides/auth/social-sign-in/auth-apple).
