# Credits

deadweights has no runtime dependencies. No file was copied from another project. These projects shaped parts of it, and the parts are named so you can check.

| Project | Licence | What it gave us |
|---|---|---|
| [theGlenn/modelfs](https://github.com/theGlenn/modelfs) | Apache-2.0 or MIT (used under MIT) | The `getattrlist(ATTR_CMNEXT_PRIVATESIZE)` request and reply layout in `helper/fsprobe.pl`, rewritten in Perl from its Rust, and the reasoning for using private sizes over clone ids |
| [Piyush-pushkar02/modelstore](https://github.com/Piyush-pushkar02/modelstore) | MIT | The order of preference for the copy that stays, and its warnings about hard links, which led us to make them opt-in |
| [hiyufan/agent-sweep](https://github.com/hiyufan/agent-sweep) | MIT | The approach to finding MCP servers with no agent above them, and agent storage paths |
| [outerarc-ai/agent-sweep](https://github.com/outerarc-ai/agent-sweep) | Apache-2.0 | Agent storage paths, and the idea of a declarative registry |
| [madhusoodhans/model-cache-cleaner](https://github.com/madhusoodhans/model-cache-cleaner) | MIT | Verified macOS paths for oMLX, MTPLX, mlx-serve, Private LLM and Google AI Edge Gallery |
| [descoped/dedupd](https://github.com/descoped/dedupd) | MIT | ModelScope cache layouts and its environment variable precedence |
| [CryogenicPlanet/agent-compress](https://github.com/CryogenicPlanet/agent-compress) | MIT | Showing that old agent sessions can be kept every byte and still resume, and the idea of measuring real disk blocks saved |
| [can1357/oh-my-pi PR 15600](https://github.com/can1357/oh-my-pi/pull/15600) | MIT | The `ditto --hfsCompression` copy, full SHA-256 check, compressed-flag and block-savings check, and handling of a macOS version whose `ditto` exits 0 without compressing |

Copyright notices for the MIT-licensed work above: (c) 2026 Piyush Pushkar; (c) 2026 hiyufan; (c) 2026 madhusoodhans; (c) 2026 Descoped; the agent-compress and oh-my-pi contributors, as stated in their repositories; and the modelfs contributors, as stated in their repositories. Their licence text is the same MIT text as in `LICENSE`.

[Mole](https://github.com/tw93/Mole) is GPL-3.0. It was read for comparison only; nothing from it is used here.
