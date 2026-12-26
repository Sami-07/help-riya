# Our own sign-in, sign-up and account menu on Clerk

Research on "custom UI components on Clerk", before anything is built. Every page below was read on 2026-12-26. Only official sources were used: Clerk's docs, changelog, pricing and terms, the `clerk/javascript` repository, and the packages installed in this repo. Nothing was run in a browser and nothing was looked at in Clerk's dashboard.

## Short answer

- **Sign-in and sign-up: build our own forms on Clerk's `useSignIn()` and `useSignUp()` hooks.** This is the only current way to get screens that are fully ours. Our setup is close to the simplest case Clerk supports: one email, one password, one emailed code at sign-up.
- **Avatar: build our own small menu** with the menu part of Base UI, which is already installed, and the sign-out code we already have. It needs no new Clerk component.
- **Nothing has to change in Clerk's dashboard** for either.
- **The price:** we then own three flows (sign-in, sign-up, forgot password) that Clerk maintains for us today. Clerk itself recommends its ready-made screens where they are good enough.
- **The safe fallback:** keep Clerk's `<SignIn>` and `<SignUp>` and restyle them further. That cannot break sign-in, but it keeps "Secured by Clerk" and Clerk's order of steps.

**One correction to the question.** It asked about signing in with an emailed code. This app does not have that. Sign-in is email and password only, and the emailed code is used once, at sign-up ([spec, section 3](https://github.com/Sami-07/help-riya/issues/27), [Clerk setup ticket](https://github.com/Sami-07/help-riya/issues/21)). Moving to emailed codes would also lock out the 10 ready-made logins, because their addresses are made up and have no inbox.

### Names used below

- **Prebuilt component**: a finished screen from Clerk, such as `<SignIn>`.
- **Custom flow**: a screen we write, which calls Clerk through hooks.
- **ClerkJS**: Clerk's browser code. It is downloaded from Clerk when the page opens and is not in `node_modules`.
- **Session**: the record that a person is signed in.
- Package paths are short: `nextjs/` and `ui/` are in `dashboard/node_modules/@clerk/`. `shared/`, `react/`, `backend/` and `mosaic/` are the folders `@clerk+<name>@…/node_modules/@clerk/<name>/` in `node_modules/.pnpm/`.

Installed versions: `@clerk/nextjs` 7.15.3, `@clerk/ui` 1.48.0, `@clerk/react` 6.22.4, `@clerk/shared` 4.55.0. 7.15.3 is also the newest release on [npm](https://www.npmjs.com/package/@clerk/nextjs), and it supports Next.js 16 from 16.0.10 (`nextjs/package.json:96`).

## What the app does today

| Where                                             | What is used                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard/app/layout.tsx:32-39`                  | `<ClerkProvider>` with the `shadcn` theme, sign-in at `/sign-in`, sign-up at `/sign-up`, `/` after both, `/sign-in` after signing out |
| `dashboard/app/globals.css:4`                     | The stylesheet of that theme                                                                                                          |
| `dashboard/app/sign-in/[[...sign-in]]/page.tsx:9` | `<SignIn fallback={<PageLoading />} />` under our logo                                                                                |
| `dashboard/app/sign-up/[[...sign-up]]/page.tsx:9` | `<SignUp fallback={<PageLoading />} />` under our logo                                                                                |
| `dashboard/proxy.ts:3-10`                         | `clerkMiddleware`. Every page except sign-in and sign-up needs a login                                                                |
| `dashboard/lib/account.ts:35-39`                  | `auth.protect()` on the server, and `currentUser()` once, to read the email for a new account                                         |
| `dashboard/components/sign-out-button.tsx:8-22`   | `useClerk().signOut({ redirectUrl: "/sign-in" })`                                                                                     |
| `dashboard/app/(dashboard)/layout.tsx:68-76`      | The email and the Sign out button, at the bottom of the side menu                                                                     |

So the screens already use our colours: the `shadcn` theme reads our own CSS variables (`ui/dist/themes/shadcn.js`). What is left of Clerk's look is the card, its order of steps, its wording and its footer.

**How our Sign out button works.** It shows "Signing out", calls `signOut`, and goes to `/sign-in`. If the call fails, the button becomes usable again. It keeps its own "working" state instead of a React transition, because `signOut` waits for its own page change and React would hold that change back until the transition ends (`sign-out-button.tsx:9`).

**Which sign-in methods are on.** The code does not say; that lives in Clerk. The tickets record, for both the development and the live setup: email and password, the email checked with a code at sign-up, and no emailed code or link for signing in. There is no social sign-in, no phone, no username and no passkeys. Device Trust (a second check on a new device) is off, and so is the lock after wrong passwords ([#21](https://github.com/Sami-07/help-riya/issues/21), [#22](https://github.com/Sami-07/help-riya/issues/22)). These were not checked again for this note.

## Sign-in and sign-up: the options

|                                     | Restyle Clerk's screens       | Clerk Elements | Our own forms on the hooks | Clerk's preview components   |
| ----------------------------------- | ----------------------------- | -------------- | -------------------------- | ---------------------------- |
| Status                              | Current, recommended by Clerk | Deprecated     | Current, called "advanced" | Experimental                 |
| Works with our versions             | Yes, in use                   | No             | Yes                        | Sign-up only                 |
| Our layout and order of steps       | No                            | Yes            | Yes                        | No                           |
| "Secured by Clerk" on the free plan | Stays                         | Not checked    | Not shown                  | Not checked                  |
| Who keeps it working                | Clerk                         | Nobody         | Us                         | Clerk, with breaking changes |

### 1. Restyle Clerk's screens with `appearance`

**What it can change**

- Colours, fonts, font sizes, corner radius and spacing, through [`variables`](https://clerk.com/docs/nextjs/guides/customizing-clerk/appearance-prop/variables). CSS variables work as values.
- Every named part, by CSS class or [`elements`](https://clerk.com/docs/nextjs/guides/customizing-clerk/appearance-prop/bring-your-own-css). A part can be hidden that way too. The `simple` theme strips Clerk's styling down for this.
- The card itself. [`options.elevation: 'flush'`](https://clerk.com/docs/nextjs/guides/customizing-clerk/appearance-prop/options) removes its border, shadow, corners, padding and footer background.
- The logo, where social buttons sit, and links to help, terms and privacy pages ([options](https://clerk.com/docs/nextjs/guides/customizing-clerk/appearance-prop/options)).
- Any wording, through the [`localization` prop](https://clerk.com/docs/guides/customizing-clerk/localization).
- The "Development mode" mark. `options.unsafe_disableDevelopmentModeWarnings` hides it. Clerk says to use that only to preview how production looks ([options](https://clerk.com/docs/nextjs/guides/customizing-clerk/appearance-prop/options)). The code shows the mark only when Clerk's setup asks for it (`ui/dist/hooks/useDevMode.js:7-11`).

**What it cannot change**

- **"Secured by Clerk" on the free plan.** Removing it from the prebuilt screens is a paid feature, from the Pro plan at $25 a month, or $20 when paid yearly ([pricing](https://clerk.com/pricing)). The mark is drawn when Clerk's server says the setup is `branded` (`ui/dist/elements/Card/CardClerkAndPagesTag.js:16,40`). CSS could hide it, but we should not: the plan says it stays, and [Clerk's terms](https://clerk.com/legal/standard-terms) forbid removing "any proprietary notices or labels". Whether that sentence covers this mark is our reading, not something Clerk spells out.
- **The order of steps.** With passwords on, Clerk's first screen shows only the email. The password field is there but hidden until the browser fills it in (`ui/dist/components/SignIn/SignInStart.js:504-541`). No documented option shows both fields at once.
- **The markup.** There is no slot for our own inputs, buttons or spinner inside the form (none is documented on the [customisation overview](https://clerk.com/docs/guides/customizing-clerk/overview)).

### 2. Clerk Elements

**Rejected: it is deprecated and does not fit our version.**

- The docs title is now ["Clerk Elements (Deprecated)"](https://clerk.com/docs/guides/customizing-clerk/elements/overview), and it names the redesigned hooks as the replacement. The [Core 3 announcement](https://clerk.com/changelog/2026-03-03-core-3) of 2026-03-03 says the same.
- The npm package is marked "no longer supported" ([@clerk/elements](https://www.npmjs.com/package/@clerk/elements)).
- The docs say it works only with [Clerk Core 2](https://clerk.com/docs/guides/customizing-clerk/elements/overview). We are on Core 3, the generation after it. The package depends on `@clerk/clerk-react` 5 and `@clerk/shared` 3, and we have `@clerk/react` 6 and `@clerk/shared` 4.
- Its package file does accept Next.js 16, so Next.js is not what blocks it.
- **The sources disagree with themselves:** the same docs page still says "As it gets closer to a stable release". The deprecation notice at the top, the changelog and npm all agree against that sentence.

### 3. Our own forms on the hooks

**What the hooks give.** In `@clerk/nextjs` 7, [`useSignIn()`](https://clerk.com/docs/nextjs/reference/hooks/use-sign-in) returns `{ signIn, errors, fetchStatus }` and [`useSignUp()`](https://clerk.com/docs/nextjs/reference/hooks/use-sign-up) returns `{ signUp, errors, fetchStatus }`. `fetchStatus` is `idle` or `fetching`. `errors.fields` holds an error per field and `errors.global` holds the rest (`shared/dist/types/state.d.ts`). Older examples with `setActive`, `prepareFirstFactor` or `isLoaded` belong to the old API, now at `@clerk/nextjs/legacy`. Do not copy those: the old API [cannot show Clerk's bot check](https://clerk.com/docs/nextjs/guides/development/custom-flows/authentication/bot-sign-up-protection).

**What each flow calls**

| Flow            | Steps                                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign in         | `signIn.password({ emailAddress, password })`, then `signIn.finalize()` when the status is `complete`                                                             |
| Sign up         | `signUp.password({ emailAddress, password })`, `signUp.verifications.sendEmailCode()`, `signUp.verifications.verifyEmailCode({ code })`, then `signUp.finalize()` |
| Forgot password | `signIn.create({ identifier })`, `signIn.resetPasswordEmailCode.sendCode()`, `.verifyCode({ code })`, `.submitPassword({ password })`, then `signIn.finalize()`   |

Sources: [email and password guide](https://clerk.com/docs/guides/development/custom-flows/authentication/email-password), [forgot password guide](https://clerk.com/docs/guides/development/custom-flows/authentication/forgot-password), and the installed types (`shared/dist/types/signInFuture.d.ts:431,497,619`, `signUpFuture.d.ts:310,316,480,510`). Clerk's bare examples, with no styling, are 114, 132 and 158 lines.

**What we have to handle ourselves**

- **The code step.** A field for the code, "I need a new code", and a way back to correct the email. Clerk's own screens make people [wait 30 seconds before asking again](https://clerk.com/docs/guides/development/custom-flows/authentication/email-sms-otp), and a code lasts 10 minutes. We would build that wait.
- **Forgot password.** Clerk's screen has it today. Without our own version, someone who forgets a password is stuck. For the 10 ready-made logins it can never work, because no inbox receives the code.
- **Errors.** Per field, plus the ones that belong to no field, plus a block. When Clerk blocks an attempt, the error has the code `action_blocked` and carries the message to show ([challenges and blocks](https://clerk.com/docs/nextjs/guides/development/custom-flows/authentication/bot-sign-up-protection#handle-a-block)).
- **Every status we do not expect.** `signIn.status` can also be `needs_second_factor`, `needs_client_trust` or `needs_protect_check` (`shared/dist/types/signInCommon.d.ts:7`). With today's settings the first two should not occur. The form must still say something and not freeze, because a changed setting in Clerk would bring them up.
- **Starting the session.** `finalize()` makes the person signed in and takes a `navigate` function. In it we check `session.currentTask`, wrap the address in `decorateUrl()` (needed for Safari), and change page ([guide](https://clerk.com/docs/guides/development/custom-flows/authentication/email-password)).
- **Going back to the page they wanted.** A signed-out visit to a page sends the browser to sign-in with a `redirect_url` in the address (`backend/dist/internal.js:433`). Clerk's screen follows it. Clerk's examples for custom flows ignore it and always go to `/`. `useClerk().buildAfterSignInUrl({ params })` (`shared/dist/types/clerk.d.ts:906`) reads it, and drops addresses on other sites (`shared/dist/internal/clerk-js/redirectUrls.js:67,91`).
- **People already signed in** who open `/sign-in`. Clerk's screen sends them on (`ui/dist/common/withRedirect.js`). Ours must do it too.
- **Password managers.** Our `TextField` turns autofill off (`dashboard/components/text-field.tsx:14`). These forms need `email`, `current-password`, `new-password` and `one-time-code` instead.

**Two traps found while reading the code**

- Clerk's examples use `<form action={…}>`, which React runs as a transition. Clerk's own page change inside the Next.js package waits for a transition to end (`nextjs/dist/esm/app-router/client/useInternalNavFun.js:25-29,52`). That is the same trap our Sign out button already hit. Use `onSubmit`, and `router.push` inside `navigate` as the examples do. This is a precaution drawn from the code; it was not tried.
- `signIn.reset()` has an [open bug](https://github.com/clerk/javascript/issues/9006): a form that already holds the old attempt can keep using it. The report is about social sign-in, which we do not use. To correct an email at sign-up we do not need `reset()`: calling `signUp.password()` again updates the same attempt ([SignUp.ts, lines 987-1000](https://github.com/clerk/javascript/blob/ad8fe238e84487a8b5bcb99fe7193b988b546996/packages/clerk-js/src/core/resources/SignUp.ts#L987-L1000)). Test that step.

### 4. Clerk's preview components

`@clerk/nextjs/preview` holds Clerk's next set of screens, from a package called Mosaic. Its own readme calls it "experimental" and says it may break in any minor release (`mosaic/README.md:29,35`). It has a new `<SignUp>` and `<UserButton>`, but "the preview has no `SignIn` yet" (`nextjs/dist/types/client-boundary/previewComponents.d.ts:29`). These are still Clerk's screens, not ours. Rejected for now.

### What Clerk recommends

Prebuilt components "when possible", for the updates and the lower upkeep ([customisation overview](https://clerk.com/docs/guides/customizing-clerk/overview)). Custom flows are "considered advanced" and "generally not recommended for most use cases". They are for apps whose needs the prebuilt screens do not meet, and support does its best but promises no fix ([custom flows overview](https://clerk.com/docs/guides/development/custom-flows/overview)). Among custom approaches, the hooks are the recommended one ([Elements page](https://clerk.com/docs/guides/customizing-clerk/elements/overview)).

## The avatar and its menu

### Clerk's `<UserButton>`

- **Can be changed:** the look of every part, the name next to the picture (`showName`), and extra links and actions in the menu ([reference](https://clerk.com/docs/nextjs/reference/components/user/user-button), [menu items](https://clerk.com/docs/nextjs/guides/customizing-clerk/adding-items/user-button)).
- **"Manage account" cannot be removed by a documented option.** The docs only describe moving it. The code always adds the two default items back (`ui/dist/utils/createCustomMenuItems.js:72,80-88`). CSS could hide it.
- **The pop-up carries "Secured by Clerk"** on the free plan (`ui/dist/elements/PopoverCard.js:56-83`).
- **It works against an earlier decision.** "Manage account" opens Clerk's profile screen, where the email can be changed. Our account row keeps the email from the first visit and never updates it (`database/account.ts:21-35`). [PR #48](https://github.com/Sami-07/help-riya/pull/48) left Clerk's menu out for that reason.
- **Cost:** about one line of code, then CSS to hide what we do not want.

### Our own

- **The picture.** `useUser()` gives [`imageUrl`, `hasImage` and the email](https://clerk.com/docs/nextjs/reference/objects/user). `hasImage` is false when Clerk is only showing a stand-in picture (`shared/dist/types/user.d.ts:115-119`). In this app almost nobody will have a real picture: there is no social sign-in to copy one from, and the dashboard has no profile screen to upload one. Only Clerk's own [hosted profile page](https://clerk.com/docs/guides/account-portal/overview) could add one. So a circle with the first letter of the email is enough.
- **No Clerk hook is needed for it.** The dashboard layout already has the email on the server (`dashboard/app/(dashboard)/layout.tsx:21`), so the avatar appears with the page and does not wait for ClerkJS.
- **The menu.** `@base-ui/react` 1.10.0 is installed and has a `menu` part. `closeOnClick={false}` on the item keeps the menu open while it says "Signing out" (`@base-ui/react/menu/item/MenuItem.d.ts:44`).
- **Signing out.** Reuse what `sign-out-button.tsx` does, including not using a transition. [`signOut()`](https://clerk.com/docs/guides/development/custom-flows/authentication/sign-out) from `useClerk()` is Clerk's documented way to do this.
- **Cost:** one small component, and almost no upkeep. It replaces the Sign out button and touches one Clerk call that we already use.

**A placement to settle:** the owner asked for the avatar at the top left. That spot holds the logo today (`(dashboard)/layout.tsx:32-34`). On a phone the side menu becomes a row at the top, so the menu has to open well there too.

## What changes outside the code

|                          | Restyle Clerk's screens        | Our own forms                              | Our own avatar menu |
| ------------------------ | ------------------------------ | ------------------------------------------ | ------------------- |
| Clerk settings to change | None                           | None                                       | None                |
| "Secured by Clerk"       | Stays on the free plan         | Not shown                                  | Not shown           |
| Bot check at sign-up     | Shown inside the form by Clerk | Shown by ClerkJS in a dialog over our page | Not involved        |

- **Branding.** Clerk's pages tie the mark to its "prebuilt UIs" ([pricing](https://clerk.com/pricing)), and only Clerk's own cards draw it. No page was found that asks a free app with its own forms to show it. No page says in so many words that it need not, either.
- **Bot protection, the current kind.** ["Challenge suspicious sign-ups"](https://clerk.com/docs/guides/protect/bot-protection) is on by default for new applications, on every plan. It checks sign-ups only, never sign-ins. In a custom flow, ClerkJS opens the check by itself and our call returns once it is passed, so we [render nothing for it](https://clerk.com/docs/nextjs/guides/development/custom-flows/authentication/bot-sign-up-protection).
- **What it needs from us:** the new hooks, `@clerk/nextjs` 7.0.0 or later, Clerk's UI still being loaded, and no content security policy that blocks it ([requirements](https://clerk.com/docs/nextjs/guides/development/custom-flows/authentication/bot-sign-up-protection#requirements)). We meet all four: this repo sets no such policy and does not turn off `prefetchUI`. Keep the `shadcn` theme on `<ClerkProvider>`, since that dialog is still Clerk's.
- **Bot protection, the older kind.** It needs `<div id="clerk-captcha" />` in the sign-up form before the first call. Without it, a real person wrongly taken for a bot is [blocked with no way to prove otherwise](https://clerk.com/docs/nextjs/guides/development/custom-flows/authentication/bot-sign-up-protection#legacy-bot-sign-up-protection). Our application was made on 2026-12-23, so it should have the current kind. Adding the empty `div` anyway covers both.
- **Testing.** In the development setup, an address with `+clerk_test` gets no email and its code is always 424242 ([test emails](https://clerk.com/docs/guides/development/testing/test-emails-and-phones)). A sign-up that carries a Testing Token [skips the bot check](https://clerk.com/docs/guides/protect/bot-protection), so automated tests do not prove that the check works. One sign-up by hand through a VPN does.
- **Our spec.** [Section 3 and the notes of #27](https://github.com/Sami-07/help-riya/issues/27) say the screens are Clerk's components and that "Secured by Clerk" stays. Both lines need changing if we build our own.

**For the owner to do in Clerk**

- Nothing is required.
- Worth one look: on the [Protections page](https://dashboard.clerk.com/~/protect/protections), a row named "Bot sign-up protection" means the older kind. Do not press "Update" there until our forms are finished, because the update [cannot be undone](https://clerk.com/docs/guides/secure/legacy-bot-protection).
- Keep "Sign-in with email code", social sign-in and Device Trust off. Turning any of them on would need new screens from us. Today Clerk's screens would pick them up by themselves.

## Recommendation

This section is judgment. The facts behind it are above.

**Build our own sign-in, sign-up and forgot-password forms on the hooks, and our own avatar menu.** The owner wants his own screens, and restyling cannot give him that: the steps and the Clerk mark stay. The usual reason to avoid custom flows is the number of cases to handle, and our settings remove most of them: no social sign-in, no second factor, no teams, no new-device check. The riskiest part, the bot check, is handled by ClerkJS.

To keep the risk to sign-in low:

1. Do the avatar menu first and on its own. It is small and cannot stop anyone from signing in.
2. Build all three forms in one change. Do not ship sign-in without forgot password.
3. Before merging, go through the real forms in the development setup: a sign-up with a code, a wrong code, a new code, a corrected email, a sign-in, a wrong password, a password reset, a return to the page first asked for, and one sign-up through a VPN.
4. Repeat sign-up and sign-in once on the live setup, with a real inbox and with one ready-made login.
5. If anything fails close to handing in, put `<SignIn />` and `<SignUp />` back. It is one line per page.

**Why not the others**

| Option                     | Main trade-off                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| Restyle Clerk's screens    | Safest and nearly free, but never fully ours: the Clerk mark and the email-first step stay     |
| Clerk Elements             | Deprecated, and made for the version of Clerk before ours                                      |
| Clerk's preview components | Experimental, has no sign-in screen, and is still Clerk's look                                 |
| `<UserButton>`             | One line, but it brings "Manage account", which can put the login's email and ours out of step |

## Not confirmed

- Which bot protection our application has. The docs say new applications get the current kind; the dashboard was not opened.
- Whether the sign-in settings are still as #21 and #22 recorded them.
- Whether Clerk's terms count "Secured by Clerk" as a "proprietary notice", and whether a custom flow on the free plan is free of any branding duty. No page says either in words.
- Whether the bot-check dialog itself shows Clerk's mark in a custom flow.
- Nothing here was built or run. How the hooks behave in this app, including the transition trap, is read from Clerk's code and docs.
- ClerkJS is not in `node_modules`. What is said about its inside comes from the [`main` branch on 2026-12-26](https://github.com/clerk/javascript/tree/ad8fe238e84487a8b5bcb99fe7193b988b546996), which can differ slightly from the version the browser downloads.
