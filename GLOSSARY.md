# Catchup

Catchup sits between the services that send a shop its events and the shop's own apps. It saves every event, passes it on, and keeps trying when an app is down.

## Language

### Who and what

**Account**:
Everything that belongs to one login: its **Senders**, **Apps** and **Events**. One login is one **Account**, and no two **Accounts** share anything.
_Avoid_: Workspace, team, organization, tenant

**Sender**:
A service that sends events to Catchup for one **Account**. Catchup knows the format of three kinds, Stripe, Shopify and GitHub, and takes any other service as the kind "Other".
_Avoid_: Source, provider, service

**Receiving URL**:
The address a **Sender** is told to send its events to. Each **Sender** has its own, and a long random part in it is all that keeps strangers out.
_Avoid_: Endpoint, webhook URL, ingest URL

**App**:
One of the account owner's own servers that receives events from Catchup, at its own address. The orders server and the analytics server are two **Apps**.
_Avoid_: Destination, endpoint, program

**Test app**:
An **App** that Catchup hosts, playing the part of the owner's server so that someone without a server can try the product. Its switch decides how it answers: Working, Slow, Too slow, Failing or Rate limited. On Rate limited it refuses events and asks us to wait, for as long as the owner picked, and is then back on Working by itself.
_Avoid_: Mock, stand-in server, demo app

**Route**:
One **Sender** going to one **App**, for example Stripe → Orders app. An **App** that receives from Stripe and Shopify has two **Routes**, and each can be paused or turned off without touching the other.
_Avoid_: Pair, line, connection, subscription

### What moves

**Event**:
One message from a **Sender**, saved exactly as it arrived. The same message arriving twice is two **Events**.
_Avoid_: Webhook, request, message

**Sample event**:
A made-up **Event** sent from the "Test" page. It arrives at a real **Receiving URL** and is treated like any other **Event**.
_Avoid_: Fake event, mock event, test event

**Delivery**:
One **Event** going to one **App**. An **Event** that goes to two **Apps** has two **Deliveries**, and each succeeds or fails by itself.
_Avoid_: Dispatch, send, forward

**Try**:
One time Catchup actually sends a **Delivery** to its **App** and waits for the answer. A **Delivery** that fails twice and then works had three **Tries**.
_Avoid_: Attempt, retry, request

**Check**:
A **Try** sent on a paused **Route** to find out whether the **App** answers again. It uses one of the **Held** **Deliveries**, a different one each time.
_Avoid_: Test, probe, ping, health check

**Re-send**:
The owner asking for a **Delivery** to go out again. It starts with a fresh set of **Tries** and keeps the same **Event**.
_Avoid_: Replay, retry, redeliver

### The states of a Delivery

**Waiting**:
A **Delivery** that has not got through yet and that Catchup is still working on.
_Avoid_: Pending, queued, in progress

**Held**:
A **Waiting** **Delivery** that is being kept back because its **Route** or its **App** is **Paused**. It goes out by itself when the pause ends.
_Avoid_: Blocked, frozen, queued

**Delivered**:
A **Delivery** whose **App** answered with success in time.
_Avoid_: Sent, succeeded, completed

**Stuck**:
A **Delivery** that failed every one of its **Tries** while its **App** was otherwise answering. Catchup has stopped, and it waits for the owner.
_Avoid_: Failed, dead, dead-lettered

**Not sent**:
A **Delivery** that was still **Waiting** when the owner turned its **Route** off.
_Avoid_: Cancelled, skipped, dropped

### When an App fails

**Paused**:
A **Route** that Catchup has stopped sending on after failures in a row, or an **App** that its owner has stopped by hand. Events keep arriving and are saved, and their **Deliveries** are **Held**.
_Avoid_: Disabled, down, suspended

**Off**:
A **Route** the owner has unticked. No new **Deliveries** are made for it.
_Avoid_: Disabled, deleted, paused

**Failing**:
An **App** that has at least one **Route** **Paused** by Catchup.
_Avoid_: Down, dead, unhealthy

**Rate limited**:
What a **Failing** **App** is called while its latest failed reply is a 429 Too Many Requests. Only the word differs: it is **Paused**, checked and counted like any other **Failing** **App**.
_Avoid_: Throttled, blocked

**Outage**:
One stretch of time in which an **App** was **Failing**, from the moment its first **Route** started failing until none is **Paused** by Catchup and everything that waited has been dealt with. Two **Routes** of one **App** failing at overlapping times are one **Outage**.
_Avoid_: Incident, issue, downtime

**Message**:
What Catchup tells the owner when something needs them or is over: by email, and always as a copy inside the product.
_Avoid_: Alert, notification, email

### Code and outages

**Repository**:
A GitHub repository that Catchup has received at least one **Event** about. An **App** can be linked to one **Repository**, the one that holds its code, and several **Apps** can share one.
_Avoid_: Repo, project, codebase

**Merge**:
Code arriving on the main branch of a **Repository**, as reported by a GitHub **Event**. The **Merges** shortly before an **Outage** are shown next to it.
_Avoid_: Deploy, release, commit, push
