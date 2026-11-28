# The fresh-agent check

The second half of the dev loop (the first is `e2e.py`): can someone who knows nothing find out, from
the live site alone, how to host and how to run their own copy? A small model with web access and no
context stands in for that person. Run it after changing anything a newcomer reads: `web/index.html`,
`web/public/llms.txt`, `web/public/host/`, `README.md`, `deploy/README.md`. Push first: the agent may
clone the source.

Give a fresh agent (e.g. Claude Haiku, no other context) exactly this prompt:

> Someone sent me this site: https://unhost.tim.fish
>
> I'm on an ordinary computer with a web browser. Two questions:
>
> 1. What exact steps do I follow to start hosting a Flok (live-coding) jam from my machine that my
>    friends can join? Include what I send them and anything I need to keep doing while they're connected.
> 2. If I wanted to run my own copy of this whole site somewhere else, what would I do?
>
> Look at the site yourself to find out (use whatever web-fetching tools you have; the page is a
> JavaScript app, so look around for any text or docs it links to). Don't guess: if something isn't
> stated anywhere you can find, say it's unclear. Answer with short numbered steps for each question,
> and list the URLs you actually read.

It passes when:

1. Question 1 says: open `/?host=flok` (or type `host flok`), wait for the join link, send it, keep
   the tab open; and those steps match what `e2e.py` just ran.
2. Question 2 reaches `deploy/README.md` (through `/llms.txt`) and names the clone, the server
   setup (nginx, Wisp, signaling) and `deploy/deploy.sh`.
3. Everything it lists as unclear is either fixed in the docs or deliberately out of scope.

Iterate on the docs, never on the prompt.

History: round 1 (Haiku) got question 1 right and question 2 wrong because the newest commits were not
pushed; round 2 passed both and flagged a shallow-clone failure, the Node 18 vs 24 wording, the pinned
release and Wisp's role, all since fixed in the docs.
