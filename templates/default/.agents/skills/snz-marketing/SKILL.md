---
name: snz-marketing
description: Use when building or revising an STTC marketing site or landing page from a brief, from approved facts and a visitor action through launch checks.
---
<!-- @snz-skill snz-marketing 252346af8674a9086ae5f2604ab289336a2ce03574853fe7e0b5690813ba2487 -->

# From a brief to a marketing site

## Start with the visitor

Identify who the page serves, the offer, the strongest approved evidence and one primary action. Use the actual destination. If proof, pricing, rights or an inbox are missing, record the gap and finish the work that does not depend on it. Never invent business facts.

Run `bun run build` and read `.snz/components-catalog.md` before composing. Use `bun run new --help` for examples. Edit source only. Follow [diagnosis](../snz-diagnose/SKILL.md) if a command fails.

## Make the offer easy to check

- Put shared public facts in the supported fields of `src/site.json`. Use them in the shell, pages and [components](../snz-component/SKILL.md). For example, with `contact.email` set, one reusable component can render `<a href="mailto:{{site.contact.email}}">Start a project</a>`. Put a local event on it with `track="Project inquiry"` on the component call if requested.
- Start at `src/pages/index.html`. Use the visitor’s language for one visible H1, the answer to their main question and a specific reason to believe it. Put the action in the page body. The shell’s navigation and footer are absent from route Markdown. Add [collections](../snz-collection/SKILL.md) only for repeated records.
- Give each public page a distinct `title` and `description` on `<SEO />` in its leading `<head>`. Keep section IDs distinct from heading slugs. Reuse project styles, responsive `Image` and meaningful alternatives. Replace starter branding and the sharing image with approved material.

To reuse one fact in a page’s description and body, put route JSON after `</head>`. Replace the example with approved copy.

```html
<head>
  <SEO title="Work" description="{{summary}}" />
</head>
<script type="application/json" data-snz>{ "summary": "Field notes on the signs, maps and website for a public archive." }</script>
<Section id="selected-work">
  <h1>Work</h1>
  <p>{{summary}}</p>
</Section>
```

## Prove the result

1. Follow [launch checks](../snz-launch/SKILL.md). With `SNZ_DEV` unset, run `bun run typecheck` and `bun run check --json --launch`. Fix source and repeat. Check the visible offer and contact details against the relevant JSON-LD, route Markdown, metadata and `llms-full.txt`. Preserve the owner’s crawler choices.
2. Run `bun run preview`. Review each changed route at phone and desktop sizes. Check legibility, focus, wrapping and cropping. Use the keyboard to reach the action. Verify its target without sending anything. Test navigation, essential content and the 404 with scripts off.
3. Hand back the routes, where to edit shared facts, checks and warnings, visual evidence and decisions still with the owner. Distinguish local readiness from deployment.
