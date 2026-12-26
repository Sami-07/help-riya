# How I worked with AI

Every prompt below is pasted as I sent it. I dictated many of them with voice to text, so some have grammar mistakes. The session file and the time (UTC) are given so you can open the session at that point.

## 1. The prompt that shaped the product most

Session `206bdf0f-2946-4ab5-ab5d-4b1f79c2f043.jsonl`, 2026-12-23 13:56. This is the first prompt of the project. `instructions.md` is the brief.

```text
/wayfinder @instructions.md
```

A few minutes later, at 14:04, I ended a longer reply with how I wanted it to work with me:

```text
Also, we have a lot of fog over here as to what to actually build to solve this problem. Try to ask one question at a time so that I have some clarity, better clarity, I would say, and can actually make good judgments so that we actually build something really solid and I actually understand how things are getting planned.
```

Wayfinder is the skill that shaped Catchup most. I used it in 19 sessions. It takes a vague idea and turns it into a map of decision tickets on GitHub, and it runs the grilling skill inside it, which questions me on one decision at a time until it is settled. It lets me brainstorm an idea that is still vague, and it puts me and any AI agent on the same page before a line of code is written. Every product and architecture decision in Catchup was made this way, and the spec was written from those tickets.

Next to it I used `/bro`, about 150 times. It makes the AI restate its last answer in plain words. I use it so the answers are coherent and clear and don't read like AI slop, which matters when I have to make a decision on what the AI just said.

One decision that came out of this, in session `c3effb86-4406-4472-ad9f-6e8dec10e5fc.jsonl`, 2026-12-23 16:18. The first line is the AI's sentence I was replying to.

```text
> in. They only got delivered when I pressed Bulk Retry myself.

Isn't it a good idea to let our product automatically bulk retry the requests that failed after all the retries when the server was down? So it can basically automatically bulk retry the requests once the servers start accepting our requests.
```

I had just run a real 20-minute outage in Hookdeck with the AI. 31 events failed, and 9 of them ran out of tries and only went out when I pressed Bulk Retry myself. Until then the AI's plan was an alert and one button to re-send. This question changed the plan to "recover by itself once her app is back, and only ask her when it can't". That became the main promise of Catchup and the title of the spec.

## 2. A time the AI was wrong

Session `63378d1c-3ad4-4cdd-9009-f7230e0eecb1.jsonl`, 2026-12-23 18:39. I dictated this prompt with voice to text, so the grammar is rough.

```text
I don't understand it. What the fuck are they talking about? Even if only a part of our app is broken, we'll still hold that with us. And then once Stripe starts accepting the request, because we'll also be sending an event, right? Every some time. And then once it starts accepting the request, we then send the rest of the request. What am I missing? Am I getting confused?
```

The AI had one failure count for a whole app, and any success reset it. I walked through the case where only the Stripe events fail while the Shopify events keep going through, and the rule didn't hold them. The AI answered "You're not confused. You found a gap in the rule I gave you." The rule became one count per sender and app pair, and that is how Catchup pauses a route today.

## 3. A prompt that failed, and how I rewrote it

Session `206bdf0f-2946-4ab5-ab5d-4b1f79c2f043.jsonl`, 2026-12-23.

The prompt that failed, 14:20:

```text
Do you think it's a good idea to leave out Kafka here? Think twice.
```

The rewrite, 14:26:

```text
I still don't get it. What is the single reason that you're saying Kafka is not a good choice here? Don't worry about cost and stuff. Just tell me a single reason why Kafka should not be used here.
```

The first prompt got me a long answer with points for Kafka and points against it, and I still didn't get it. Asking for a single reason got me one I could test: Kafka tracks progress as one bookmark per reader, and Catchup has to track every event separately. I asked a few sharper questions after that and went with Postgres for the first version 15 minutes later. Kafka did not go away. It ended up as the right option at large scale: in `ARCHITECTURE.md` it goes in front of Postgres to accept events when one database can't write fast enough, while Postgres keeps tracking each delivery.

## 4. A decision I made against the AI's suggestion

Session `be89c696-9d29-4f7e-b847-e40b959217af.jsonl`, 2026-12-24. Two prompts, at 13:59 and 14:04.

```text
I'm not saying we should go with lgBoss, but I just want you to think like a senior engineer and decide the best thing. Don't try to take shortcuts, and think from the production perspective, not just a sample test app.
```

```text
Dude, would you just said hook deck and people would do exactly what I mean they probably would use like a queue system like PG boss or something, right? So why are you not telling me to use that? Why are they going with the shortcut?
```

The AI wanted to write its own queue on a Postgres table. I asked a second model through Codex, and it picked the hand-written table too. I pushed back because the AI had just told me that real webhook products keep a separate queue. We tested pg-boss in a throwaway prototype before deciding. It passed all 12 cases, including a worker killed in the middle of a delivery, and pg-boss runs the queue today.

## 5. Rules files, skills and agent setup

The skills I used most are `/wayfinder`, grilling and `/bro`. They are described under 1.

**Where the skills come from.** Most of them are not mine. `/wayfinder`, grilling, `/to-spec`, `/to-tickets`, `/implement-spec`, `pr`, `tdd`, `prototype` and `research` are from [Matt Pocock's skills](https://github.com/mattpocock/skills). `/bro` is from [pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan (poteto). I keep one shared copy of them and I changed several to suit my needs and my workflow. Some of the changes:

- **`pr`: a proof step.** Before it writes a pull request body, the agent records the change working in the real app, with a caption for each claim, and names any claim it could not show as unproven. During this build I also had it crop the recordings so they are short.
- **`implement` and `implement-spec`: they call the `pr` skill** when the work goes up as a pull request, so every pull request gets that proof.
- **Matt's `code-review` is left out.** A skill with that name hides Claude Code's built-in review, which looks for bugs, and I wanted the built-in one.
- **Only the skills I use are installed.** 18 of the 27 in Matt's pack and 14 of the 60 in pstack.
- **For this build I changed `/implement-spec` further in the prompt itself.** One pull request per ticket, two reviewers on each, three review rounds at most, and nothing live touched.

**The agent setup.** Session `f0ead64f-1b78-4eda-8f77-553d90f4f616.jsonl`, 2026-12-24 20:10. By this point the planning was done. I had cleared the fog on the problem with `/wayfinder`, grilling and `/bro`, written the spec (issue 27) with `/to-spec`, and split it into 14 build tickets with `/to-tickets`. This is the prompt where I decided how the build would run.

```text
https://github.com/Sami-07/help-riya/issues/27

Okay, so I have this parent ticket which contains a bunch of sub-issues. How do I let a single main agent build each thing in a subagent and run code review and keep merging, like keep opening a PR using a PR skill and merge it to main as it completes?

I wanna use Matt pocock's "implement" skill or should I use "implement-spec"

also I want it to keep building.
cause I gonna head to bed as soon as I ask it to start implementing since we have worked sooo hard and built the entire spec and map for a big amount of time so that agent can work with all the finalised deicsions.

But if the agent really needs something from me which is a blocker for future tickets, then I think it should stop Or it should stop when it's not sure about Something that is riskier, and the agent itself cannot decide it. Otherwise it should just continue and keep building, testing and merging PRs.


What do I send as prompt in a new session? Also, the sub-agent should always be Opus 5.6 on high thinking. And even the code reviews should be on the same model and thinking level. The orchestrator will be on Fable 5.2 high thinking. The orchestrator will not implement anything by itself. It will only spawn sub-agents for the implementation and code reviews. so that the orchestrator's context doesn't get bloated.
```

One main agent ran the whole build and never wrote code itself. It started a builder for each ticket and two reviewers for each pull request, one for bugs and one that checked the ticket's acceptance criteria. I did it this way so the main agent's context stayed small over a build that took more than a day.

**What else I used, and why.**

- **A global rules file, `AGENTS.md`.** It tells the AI to talk plainly, show proof for every claim, never build a fake version of a feature, and make the smallest change. I wrote it because I wanted common rules that are followed by default in every session.
- **Git worktrees**, so several tickets could be built at the same time once one at a time proved too slow.
- **Tests on GitHub CI, not on my laptop.** With several builders running, my laptop was getting damn slow, so the tests ran directly on GitHub's CI.
- **A memory folder.** The AI saved a note each time I corrected how it worked, and read the notes in later sessions. Examples: test a competitor hands-on before making a claim about it, use a proven library before writing our own, never cut what the spec promises.

## Tools and models

- **Claude Code** (the Claude desktop app), for every session.
- **Claude Fable 5.2**, high effort, as the orchestrator. It ran the planning sessions and the main agent that directed the build.
- **Claude Opus 5.6**, high effort, for the builders and reviewers the main agent started (219 of them).
- **GPT 6.3 Astra** through the Codex CLI, for a second opinion twice: the queue choice and the send limits.
- **Claude's built-in browser and Claude in Chrome**, to test the screens and set up the hosting.
- **Web search**, for research.
- **Eraser**, for the two diagrams in `ARCHITECTURE.md`.
- **Gmail**, connected to Claude, to check that the alert emails arrived.

## What I disagree with in Paxel's report

The report is in `paxel-report.png` (a screenshot of the whole page) and `paxel-report.pdf` (the same screenshot as a PDF). It is also online at https://paxel.ycombinator.com/results/saaqtssf.

The report page does not show the five dimensions (steering, execution, engineering, product instinct and planning), so I asked the chat on the report page for them. Its answer is in `paxel-five-dimensions.png`. It says the report gives written feedback on each one and no number scores.

I disagree with two things in the report.

**It says none of my decisions had a good result.** The report found 61 decisions and says the tracked positive outcomes were 0 of 61. That can't be right. For example, I chose pg-boss over a hand-written queue and the prototype passed all 12 cases (section 4), and the fix to the retry rule (section 2) is in the product. I think the tool could not link my decisions to their results. The report itself says not to lean on these numbers: "the concrete corrections are stronger evidence than those outcome labels".

**It calls me a night owl.** The report says "57% of commits between 10pm-2am". Only 11 of my 57 commits (19%) fall in that window in India time, which is where I work. Paxel's 57% matches 4 of the 7 commits I pushed directly, so it looks like it skipped the 50 that were merged through pull requests.

## Hours spent

Around 20 of my own time. Around 8 on research and planning the product, and around 12 on directing the build, reviewing and testing. Paxel shows 40 hours. I think it counts the whole time the sessions were running, which includes the agents building on their own and four waits on Claude rate limits.

## What is in `/ai/sessions`

- **27 session files.** These are all the sessions I had while building this project, from 2026-12-23 to 2026-12-26, copied from `~/.claude/projects/`.
- **The subagent records are left out.** There are 386 of them and they take 791 MB. The AI started every subagent by itself. I never typed a prompt to one, so none of my prompts are in them. Every brief the AI wrote for a subagent is in the main sessions, as the input of the `Agent` tool.
- **What I removed.** Keys, tokens and passwords, email addresses, my full name and my city, screenshots, the pages the AI read in my own Chrome (they showed my accounts), my personal writing notes, and the random part of live addresses. Each one is replaced by a marker such as `[removed: email]` or `[screenshot removed]`. Nothing else is changed.
- **One session is split in two.** It was over GitHub's 100 MB limit for one file. The parts are numbered and go in order.
- **Messages I typed while the AI was working** are stored by Claude Code as `queue-operation` entries, not as `user` entries. Search for both to see every prompt.
