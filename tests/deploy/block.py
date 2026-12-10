#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Prints the fenced code block that follows the marker <!-- check-deploy: NAME --> in a markdown file (the guide
# doc/browser-port/deploy.md), without the fence lines. Exit status 1 (and a message) if there is none, or no closing
# fence. tests/deploy/check-deploy.sh runs the guide's commands through this, so the guide cannot drift from what
# the test does.
#
#   python3 -I tests/deploy/block.py doc/browser-port/deploy.md package
import re
import sys


def main():
    if len(sys.argv) != 3:
        sys.exit("usage: block.py FILE NAME")
    path, name = sys.argv[1], sys.argv[2]
    lines = open(path, encoding="utf-8").read().split("\n")
    marker = "<!-- check-deploy: %s -->" % name
    for i, line in enumerate(lines):
        if line.strip() == marker:
            j = i + 1
            if j >= len(lines) or not re.match(r"^```", lines[j]):
                sys.exit("block.py: %s: no code block after the marker %r" % (path, name))
            out = []
            for k in range(j + 1, len(lines)):
                if lines[k].startswith("```"):
                    print("\n".join(out))
                    return
                out.append(lines[k])
            sys.exit("block.py: %s: the block %r is not closed" % (path, name))
    sys.exit("block.py: %s: no marker %r" % (path, name))


main()
