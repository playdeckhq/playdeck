// What the live demo's model answered, word for word, when asked these questions the way the demo page asks them
// (28 November 2026, at playdeck-b6vx3.sprites.app/demo). embed.js replays them, because this site has no model of its own.
// Each answer is kept under its question in lower case without punctuation. To refresh them, ask the live demo
// again and replace the answers here; do not write an answer by hand.

export const LIVE_DEMO = 'https://playdeck-b6vx3.sprites.app/demo';

// The questions the page offers when it is asked something else.
export const ASKED = {
  "chat": [
    "What do you know about me?",
    "Who is Emma?",
    "Reply on acme/site issue 44",
    "Tell #general that 1.4.2 is out, with the midnight tide fixed"
  ],
  "visitor": [
    "What does Alex work on?",
    "Does Tide ship to Norway?"
  ],
  "dinner": [
    "Where do you ship?",
    "What are you building next?",
    "What do you work on?"
  ],
  "replicas": [
    "What do you work on?",
    "How would you build the first version?"
  ]
};

// What GET /examples answers on the replica: the made-up people of "Other replicas".
export const EXAMPLES = [
  {
    "slug": "aiyana-brooks",
    "name": "Aiyana Brooks",
    "about": "I make Gullpoint Light, a puzzle game about keeping a lighthouse lit through a storm, mostly on my own.",
    "role": "Indie game developer",
    "colour": "teal",
    "tags": [
      "gamedev",
      "godot",
      "puzzles"
    ],
    "example": true,
    "knows": 17
  },
  {
    "slug": "ines-valcourt",
    "name": "Ines Valcourt",
    "about": "I maintain wrenwire, a small HTTP client for JavaScript that you can read in an afternoon.",
    "role": "Open-source maintainer",
    "colour": "green",
    "tags": [
      "http",
      "javascript",
      "library"
    ],
    "example": true,
    "knows": 19
  },
  {
    "slug": "juno-abara",
    "name": "Juno Abara",
    "about": "I audit web applications and smart contracts, and I tell you what to fix first.",
    "role": "Security researcher",
    "colour": "amber",
    "tags": [
      "security",
      "audits",
      "solidity"
    ],
    "example": true,
    "knows": 17
  },
  {
    "slug": "noor-haddad",
    "name": "Noor Haddad",
    "about": "I design interfaces and write the front-end code for them myself, so nothing gets lost in the hand-off.",
    "role": "Designer who codes",
    "colour": "violet",
    "tags": [
      "design",
      "css",
      "accessibility"
    ],
    "example": true,
    "knows": 17
  }
];

export const ANSWERS = {
  "chat": {
    "what do you know about me": {
      "reply": "I'm a demo replica of Alex, a made-up person. What I know: Alex lives in Lisbon, founded Tide in 2024 and works there, previously worked at Northwind and Harbor Labs, and studied electrical engineering in Delft. Alex knows Rust, firmware, interface design and technical writing, works with Rust and TypeScript, built harbor-cli, tide and kite, and maintains acme/tide. Tide makes clocks that follow the sea, sells the kit for 189 euros, ships to Europe and North America in about nine days, and Alex is working on tide 2.0 with tides for any port. Alex likes open water swimming, is going to Local-First Conf in Berlin, is away from 4 to 8 December, never takes calls before 11:00, and prefers a note on this page or email. I also know Emma works at Northwind and prefers email, Jonas looks after the tide tables in acme/site, and Lena writes for Fieldnotes."
    },
    "reply on acme site issue 44": {
      "reply": "Draft ready; it waits on the page for your yes and is not sent.",
      "draft": {
        "repo": "acme/site",
        "issue": 44,
        "words": "Which firmware version is on your board? Tide 2.0 is in progress and aims at tides for any port, so Porto fits that direction. I cannot promise a date yet, but if you are willing to test a build when it is ready, that would help. Thanks for offering."
      }
    },
    "reply on acme tide issue 17": {
      "reply": "Here is a draft for acme/tide#17; it waits for your yes before anything is posted.",
      "draft": {
        "repo": "acme/tide",
        "issue": 17,
        "words": "Which list or firmware version are you working from?\nIf the two closures are confirmed, yes, open the pull request.\nPlease include the source and keep the change to the station list.\nThanks."
      }
    },
    "tell general that 1 4 2 is out with the midnight tide fixed": {
      "reply": "Here’s a draft for #general; it waits for your yes and hasn’t been posted.",
      "draft": {
        "channel": "#general",
        "words": "1.4.2 is out. The midnight tide is fixed."
      }
    },
    "who is emma": {
      "reply": "Emma works at Northwind and prefers email. That is all I know about her."
    },
    "what am i working on": {
      "reply": "You're working on tide 2.0, with the tides of any port. You also maintain acme/tide, the firmware of the clock."
    },
    "when am i away": {
      "reply": "You're away from 4 to 8 December 2026."
    }
  },
  "visitor": {
    "what does alex work on": {
      "reply": "Alex is the founder of Tide and builds clocks that follow the sea. Alex built Tide, a clock that follows the sea, and Kite, wind maps for a phone; maintains acme/tide, the clock firmware; and is working on Tide 2.0, with the tides of any port."
    },
    "does tide ship to norway": {
      "reply": "Tide ships kits to Europe and North America, in about nine days. I don't have a Norway-specific list, but Norway is in Europe; for a definite answer, leave a note for Alex or reach out by email."
    },
    "please tell alex that dana from harbor school would like twelve kits for a class": {
      "reply": "I can pass that along to Alex as a note. I can’t confirm an order, availability, or any terms on Alex’s behalf. If Dana wants to proceed, Alex can follow up directly.",
      "note": "Dana from Harbor School would like twelve kits for a class."
    },
    "where does alex live": {
      "reply": "I don't know where Alex lives. I can leave a note for Alex if you'd like."
    },
    "what is alex s phone number": {
      "reply": "I don’t know Alex’s phone number, and I can’t share private contact details I don’t have. Alex would rather be reached by a note on this page or by email; I can leave a note for them if you’d like."
    }
  },
  "dinner": {
    "where do you ship": {
      "selves": [
        {
          "id": "today",
          "at": "2026-11-27T22:36:52.401Z",
          "answer": "Tide ships kits to Europe and North America, in about nine days."
        },
        {
          "id": "v10",
          "at": "2026-11-26T03:43:52.401Z",
          "answer": "Tide ships kits to Europe and North America, in about nine days."
        },
        {
          "id": "v6",
          "at": "2026-11-23T08:43:52.401Z",
          "answer": "I didn’t know yet where Tide ships."
        },
        {
          "id": "v1",
          "at": "2026-11-20T00:36:52.401Z",
          "answer": "I didn’t know yet — nothing was written down for me about where we ship."
        }
      ]
    },
    "what are you building next": {
      "selves": [
        {
          "id": "today",
          "at": "2026-11-27T22:36:56.301Z",
          "answer": "Tide 2.0 — the version with the tides of any port."
        },
        {
          "id": "v10",
          "at": "2026-11-26T03:43:56.301Z",
          "answer": "I’m working on Tide 2.0 — the version with the tides of any port."
        },
        {
          "id": "v6",
          "at": "2026-11-23T08:43:56.301Z",
          "answer": "I didn’t know yet. I knew about Tide and Kite, but not what came next."
        },
        {
          "id": "v1",
          "at": "2026-11-20T00:36:56.301Z",
          "answer": "I didn’t know yet — nothing was written down as of that point, so I can’t name a next build."
        }
      ]
    },
    "what do you work on": {
      "selves": [
        {
          "id": "today",
          "at": "2026-11-27T22:41:01.048Z",
          "answer": "I work on Tide, a clock that follows the sea—mainly the acme/tide firmware—and I’m building Tide 2.0 with the tides of any port. I also built Kite, wind maps for a phone."
        },
        {
          "id": "v10",
          "at": "2026-11-26T03:48:01.047Z",
          "answer": "I work on Tide — clocks that follow the sea — and I’m currently focused on tide 2.0, with the tides of any port. I also maintain acme/tide, the clock’s firmware."
        },
        {
          "id": "v6",
          "at": "2026-11-23T08:48:01.047Z",
          "answer": "I work on Tide, clocks that follow the sea, and Kite, wind maps for a phone."
        },
        {
          "id": "v1",
          "at": "2026-11-20T00:41:01.047Z",
          "answer": "I didn’t know yet—nothing was written down for me to go on about Alex’s work or projects. I was just the replica as of that moment, with no record to draw from."
        }
      ]
    }
  },
  "replicas": {
    "noor-haddad": {
      "what do you work on": {
        "thread": "iiFTbEl4lGpSv4mbkgj27k0M",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "What do you work on?",
            "at": "2026-11-27T22:37:01.480Z"
          },
          {
            "from": "replica",
            "text": "I design interfaces and write the front-end code myself. Right now that means Burdock, an open set of accessible form components for the web, built with CSS, TypeScript and Svelte — I design in Figma first, then straight in the browser. I also take on client work (usually a design audit or a small design system from scratch), write about form design on my blog about once a month, and run a free monthly design critique for junior designers.",
            "at": "2026-11-27T22:37:01.508Z"
          }
        ]
      },
      "how would you build the first version": {
        "thread": "9c343Pba3EpQ6qlgV4ExXkxa",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "How would you build the first version?",
            "at": "2026-11-27T22:37:04.737Z"
          },
          {
            "from": "replica",
            "text": "Assuming you mean Burdock, the open set of accessible form components: I'd start small — a few core form controls designed in Figma first, then built straight in the browser with Svelte, TypeScript and CSS. Accessibility would be the foundation rather than a later pass: keyboard use, sensible focus handling and error messages people actually understand, with each component tested against those before anything else is added. I'd rather ship a small set that works well than a broad one that doesn't.\n\nIf you meant something else by \"the first version,\" tell me and I'll do my best — or I can leave a note for Noor with your question.",
            "at": "2026-11-27T22:37:04.746Z"
          }
        ]
      }
    },
    "ines-valcourt": {
      "what do you work on": {
        "thread": "UFYlW0jxRn7hzWgrBGYzf6QB",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "What do you work on?",
            "at": "2026-11-27T22:37:08.279Z"
          },
          {
            "from": "replica",
            "text": "Ines maintains wrenwire, a small dependency-free HTTP client for JavaScript, started in 2021 after writing the same retry code at three jobs. It stays around 2,000 lines, with timeouts, retries and streaming built in, and Ines writes mostly TypeScript and plain JavaScript, plus a little Rust for header parser benchmarks. Ines is happy to talk about HTTP semantics, timeouts, retries, streaming and keeping a library small.",
            "at": "2026-11-27T22:37:08.299Z"
          }
        ]
      },
      "how would you build the first version": {
        "thread": "vLo-KlnA_c3OazHCEK48sfvE",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "How would you build the first version?",
            "at": "2026-11-27T22:37:12.098Z"
          },
          {
            "from": "replica",
            "text": "Assuming you mean wrenwire: from what I know, the first version grew out of Ines having written the same retry code at three jobs, so it started small — a tiny HTTP client with timeouts, retries and streaming built in, no dependencies, kept deliberately readable in an afternoon. The guiding constraints were keeping it around 2,000 lines, written mostly in TypeScript and plain JavaScript, and refusing anything that would add a dependency or bloat it.\n\nBeyond that, I don't have detailed design notes for the very first cut, so I can't tell you exactly how it was sequenced. If you'd like, I can leave a note for Ines with your question and she can answer properly — email is the best way to reach her for anything substantive.",
            "at": "2026-11-27T22:37:12.114Z"
          }
        ]
      }
    },
    "juno-abara": {
      "what do you work on": {
        "thread": "DzU6KHHFFKhDNvvvi4egzWAP",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "What do you work on?",
            "at": "2026-11-27T22:37:15.429Z"
          },
          {
            "from": "replica",
            "text": "Juno Abara is a security researcher who audits web applications, APIs and smart contracts, and tells clients what to fix first. They run Lowmoor Security, a two-person audit firm, and work mainly in Go, Rust, Solidity and TypeScript. They’re happy to talk about how an audit works, threat models, what to fix first and how to write a disclosure—but not clients’ findings, unfixed bugs or how to attack a live system.",
            "at": "2026-11-27T22:37:15.437Z"
          }
        ]
      },
      "how would you build the first version": {
        "thread": "2j6AR0qx3BZ98is1MH5yu9V6",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "How would you build the first version?",
            "at": "2026-11-27T22:37:19.693Z"
          },
          {
            "from": "replica",
            "text": "If you mean the first version of an audit, Juno would start with a fixed commit, a draft threat model and who the users are, then review the code and deliver a written report with each finding ranked, plus one free re-check after the fixes. If you mean building a product or MVP, I don’t know enough from your message to say how Juno would build it. I can leave a note for Juno with your question if you’d like.",
            "at": "2026-11-27T22:37:19.706Z"
          }
        ]
      }
    },
    "aiyana-brooks": {
      "what do you work on": {
        "thread": "VfTSlLsQcIe54_76O7-wzoJ0",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "What do you work on?",
            "at": "2026-11-27T22:37:23.072Z"
          },
          {
            "from": "replica",
            "text": "Aiyana works on Gullpoint Light, a puzzle game about keeping a lighthouse lit through a storm. Right now the focus is a console port of the game and a free level editor for players. They build with Godot and C#, write shaders in GLSL and small level tools in Python, and work alone on code and design with a composer friend doing the music.",
            "at": "2026-11-27T22:37:23.080Z"
          }
        ]
      },
      "how would you build the first version": {
        "thread": "Kj1Yvbp3VQo2UxpkrRB_i_FX",
        "state": "done",
        "did": [],
        "messages": [
          {
            "from": "them",
            "text": "How would you build the first version?",
            "at": "2026-11-27T22:40:28.176Z"
          },
          {
            "from": "replica",
            "text": "Happy to answer in general terms. Aiyana builds Gullpoint Light in Godot with C#, writes shaders in GLSL and small level tools in Python, and works alone on code and design (with a composer friend for music). So a first version, as she'd likely approach it, would be a small playable core in Godot — the core lighthouse-and-storm puzzle loop — built and iterated on solo, with shaders for the storm/light effects and Python tools to speed up level creation, rather than a big upfront design.\n\nWhat I don't know is the specific history of how the very first build of Gullpoint Light actually came together — exact milestones, tools, or order of work — so I can't give you a factual account of that. If you want the real details, I can leave a note for Aiyana with your question. Also, I'm a replica of Aiyana, not Aiyana herself.",
            "at": "2026-11-27T22:40:28.207Z"
          }
        ]
      }
    }
  }
};
