// SPDX-License-Identifier: GPL-2.0-or-later
//
// The Quake II data files this page knows by name, size and checksum (analogue of doomlegacy-browser web/iwads.js).
// tests/web/gamedata-table.js checks this table against scripts/fetch-test-data.sh and doc/020_installation.md, and
// src/common/filesystem.c's id table (fs_id_hashes) against it, so they cannot drift.
//
//   Q2_PAKS         each pak of id Software's: where the game looks for it (path, below the data directory), which
//                   release it is, and what is known of it. size and sha256 are null where nothing reliable is
//                   documented: doc/020_installation.md lists only the MD5 sums of the retail paks. A pak with a null
//                   sha256 is recognised by its MD5 (here and in the host's refusal to send id's paks,
//                   src/common/filesystem.c) and by its name and place in an id game directory.
//   Q2_GAME_DIRS    the game directories the page keeps files for, and what each is called.
//   Q2_POINT320     what is inside the 3.20 point release (q2-3.20-x86-full-ctf.exe, never hosted by this page): the
//                   paks the page takes out of it, with their sizes and SHA-256 sums. Where to get the .exe, and its own
//                   size and SHA-256, are config.js's (point320).
//
// The SHA-256 sums of the 3.20 paks were taken from q2-3.20-x86-full-ctf.exe (SHA-256 f82197c8...488baa) after their
// MD5 sums matched doc/020_installation.md. The demo's pak0 is the one in q2-314-demo-x86.exe (MD5 27d77240..., as
// scripts/fetch-test-data.sh checks).
window.Q2_PAKS = [
  { path: 'baseq2/pak0.pak', game: 'Quake II demo 3.14', demo: true, size: 49951322,
    sha256: 'cae257182f34d3913f3d663e1d7cf865d668feda6af393d4ecf3e9e408b48d09', md5: '27d77240466ec4f3253256832b54db8a' },
  { path: 'baseq2/pak0.pak', game: 'Quake II (retail) pak0', size: null, sha256: null, md5: '1ec55a724dc3109fd50dde71ab581d70' },
  { path: 'baseq2/pak1.pak', game: 'Quake II 3.20 pak1', size: 12992754,
    sha256: '678210ecd1b27dde1c645660333a1a7b139d849425793859657f804d379b62ad', md5: '42663ea709b7cd3eb9b634b36cfecb1a' },
  { path: 'baseq2/pak2.pak', game: 'Quake II 3.20 pak2', size: 45055,
    sha256: 'cb88d584ef939d08e24433a6cf86274737303fac2bbd94415927a75e6b269dd8', md5: 'c8217cc5557b672a87fc210c2347d98d' },
  { path: 'ctf/pak0.pak', game: 'Quake II: Capture the Flag 3.20', size: 12101005,
    sha256: '04b4aab58c68a39f6ee59c47460f2c4e1bb9e4821d07df3f949d7706c919e16a', md5: '1f6bd3d4c08f7ed8c037b12fcffd2eb5' },
  { path: 'xatrix/pak0.pak', game: 'The Reckoning pak0', size: null, sha256: null, md5: 'f5e7b04f7d6b9530c59c5e1daa873b51' },
  { path: 'rogue/pak0.pak', game: 'Ground Zero pak0', size: null, sha256: null, md5: '5e2ecbe9287152a1e6e0d77b3f47dcb2' }
];

window.Q2_GAME_DIRS = { baseq2: 'Quake II', ctf: 'Capture the Flag', xatrix: 'The Reckoning', rogue: 'Ground Zero' };

window.Q2_POINT320 = {
  name: 'Quake II 3.20 point release (with Capture the Flag)',
  paks: [
    { entry: 'baseq2/pak1.pak', path: 'baseq2/pak1.pak', size: 12992754 },
    { entry: 'baseq2/pak2.pak', path: 'baseq2/pak2.pak', size: 45055 },
    { entry: 'ctf/pak0.pak', path: 'ctf/pak0.pak', size: 12101005 }
  ]
};
