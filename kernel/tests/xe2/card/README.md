# On the real card

Runs the code that `src/gfx/xe2/` makes, and the state and commands around it,
on the Arc B580 of the build machine, under Linux. It's a host tool, not the
system's. **The card draws the user's desktop**, and a shader that hangs can
take the session with it, so nothing is run before the user has said "now".

This kit has never been run on a card. The compiler has: on 2026-12-24
TypeScriptOS drew its desktop on this one with it (the compositor's shaders,
`gfx=arc`), for two minutes and without an error. Textures were linear then.
They're in tiles now, which the copy engine writes and reads back
(`state/copies.ts`): that has never been on a card, and neither has what
`hal.ts`, `hal-rays.ts` (the pipes) and `hal-triangles.ts` (DOOM (RT)) come to. What's said below of what may happen is from reading Linux's driver
(6.12's sources; the machine has a newer one), not from having seen it.

## In short

```sh
cd kernel
tests/xe2/card/run.sh prepare      # makes the jobs and tries them; any time, no card
tests/xe2/card/run.sh stand-in     # the whole run by a made-up card; any time
# The user has saved their work, and says "now":
touch ~/.cache/jsos-staged/arc-notes/CARD-OK
tests/xe2/card/run.sh 1 2          # no shader: the way in, and the copies
tests/xe2/card/run.sh              # then all that haven't passed yet
rm ~/.cache/jsos-staged/arc-notes/CARD-OK
```

`CARD-OK` is made by the main agent when the user has said "now" to it, right
before, or by the user, and by nobody else: no script, no test, no other agent.
Without it `run.sh`, `run.mjs` and the program itself (`linux.c`) refuse; after
three hours it isn't good any more; and when it goes, what's running is taken
off the card within a moment. To stop everything at once: `rm` it, or Ctrl-C.

`prepare` and `stand-in` take some minutes each. The real run should take less
than a minute for all steps, if nothing hangs: some 300 batches, each of a few
thousand pixels at most, but for the last step's, which draw the same many times
over. That's reckoned from what everything around the batches takes; the card's
own time isn't known.

**The first thing that's wrong ends the run**: a picture, a number, a batch that
doesn't end, a word of Linux's driver. `--go-on` (before the steps) is for
whoever wants to know what else is wrong: then a wrong picture doesn't end it.
Anything else still does.

At the end there's one table: which steps are right, what's wrong first and
where to look then, and how long each shader took on the GPU, ours beside
Mesa's. It's in `result.txt`, too, and the times in `times.json`.

## The steps

Each is run only when all before it have passed, with the same jobs. What rays
are made of comes first, piece by piece, and then the rays; what they have
nothing of comes after them. How likely one is to freeze the desktop for longer
than a few seconds is a guess, to compare the steps by: nobody has measured it.

| Step | What it adds                                                                                             | If it's wrong                    | Freezes                                  |
| ---: | -------------------------------------------------------------------------------------------------------- | -------------------------------- | ---------------------------------------- |
|    0 | asks what card it is; always done first                                                                  | another card, or another table   | no: nothing's run                        |
|    1 | no shader: a batch that writes numbers; then all of the state                                            | the way in, `state/context.ts`   | very unlikely                            |
|    2 | the copy engine alone: pictures to tiles, from them, there and back, whole and in part, to the last byte | `state/copies.ts`, `layOf()`     | the least likely of all: it doesn't draw |
|    3 | the smallest shaders, which end at once                                                                  | payloads, `state/pipeline.ts`    | very unlikely                            |
|    4 | the compositor's windows, which TypeScriptOS has drawn on this card, but from linear textures            | tiles that are sampled           | very unlikely                            |
|    5 | arithmetic, branches, a loop of eight turns                                                              | `encode/`, `select/`             | unlikely                                 |
|    6 | uniforms, buffers, scratch, spilled registers, a way through a buffer that ends where that says          | `messages/`, `state/surfaces.ts` | unlikely; scratch memory the most        |
|    7 | targets and textures of the formats rays have, several at once, passes, depth, 4 samples                 | the same                         | unlikely                                 |
|    8 | the HAL's shapes, video and meshes                                                                       | `hal.ts`                         | unlikely                                 |
|    9 | the pipes: rays to capsules, with 1 and 4 samples                                                        | `hal-rays.ts`: loops             | a real risk: maybe 1 in 20               |
|   10 | DOOM (RT): all of the triangles' shaders, with 1 and 4 samples                                           | `hal-triangles.ts`: loops, stack | the likeliest: maybe 1 in 10             |
|   11 | the other formats, samplers, and how exact the math unit is                                              | `messages/`; or only numbers     | unlikely                                 |
|   12 | Mesa's code for all of our shaders                                                                       | how the tests describe it        | unlikely, once 10 has passed             |
|   13 | larger pictures of the HAL's, beside the software rasterizer's                                           |                                  | unlikely                                 |
|   14 | every shader's time, ours and Mesa's: what was right before, drawn up to 512 times over                  | `timing.mjs`                     | unlikely; the desktop may stutter        |

In 3, 5, 6, 7 and 11 each shader is Mesa's compiler's first, then ours that
waits after everything, then ours as it is. So the first of the three that's
wrong says where it is: the state (or the test), the compiler, or only `waits/`.
In 4 and 8 to 10 it's the last two of them.

A frame of rays has a texture for each of its passes, and all that have one
sample are compared, in the order they're drawn: the first that's wrong is named
by its shader (`direct`, `lit and reflected`), which is the one to look at. Where a
pixel has four, `first`'s isn't, as the order of samples in memory is only the
card's: what's wrong there shows in what `lamplight` makes of it.

## Before

**Save and close**: everything with unsaved work; browsers' half-written
forms; games, video calls, virtual machines; anything that runs long in the
session, and that's agents and builds, too: if the session ends, they do.
Commit or write down where they are. Whatever's on the disk is safe but for
the last seconds, as with any crash.

The safest way is without a desktop: log out, Ctrl+Alt+F3, log in on that text
console, and run it there (somebody has to have made `CARD-OK` before; or make
it there, as it's you who say "now"). Then there's no session to lose, and
what happens stays readable. (The agent ends with the session, so it can't
watch; the log is there for it afterwards.) In the desktop it's more convenient, and what's
drawn there meanwhile may stutter.

If you'd like a way in when the screen is gone: `sudo systemctl start sshd`
before, and another computer or a phone. It isn't running otherwise.

## If it hangs

What should happen: the batch doesn't end; the card has only one engine that
draws, so the desktop's picture stands still, with or without the pointer. The
card tries to put our work aside, which a hung shader doesn't let it; after
about 0.7 s it resets the engine, or Linux's driver gives up on the batch
after 5 s. Only our program loses its work, and the desktop goes on. `run.sh`
says `STOPPED`, and runs nothing more.

What can happen instead:

1. **The picture comes back, but programs are broken or gone.** The reset took
   others' work along. KWin and most programs start their drawing again; some
   (browsers, games, XWayland's) may show nonsense or end. Restart those, or
   log out and in.
2. **The picture stays frozen.** Wait 30 seconds. Then Ctrl+Alt+F3: if a
   console comes, log in, look at the log (below), and
   `sudo systemctl restart plasmalogin` starts the desktop anew. **The session
   and all in it are lost** by that.
3. **No console, either.** If the driver has given the card up ("wedged"),
   nothing draws until the next boot. By ssh, or blindly on the console:
   `sudo reboot`. Else Alt+SysRq+S, then U, then B (with a second between
   them): the disks are written, and it restarts. SysRq is on here.
4. **Nothing helps.** Hold the power button. The filesystem (btrfs) is made to
   survive that.

A reset can't harm the card itself, as far as is known: nothing here touches
clocks, voltages, fans or its flash.

## Afterwards

What was run is in `~/.cache/jsos-staged/xe2-card/results/TIME/`: `result.txt`
has the table, `log.txt` everything (times are UTC). Every line of that is on
the disk before a job begins, so if the computer stopped, **the last `running`
that has no `right` or `WRONG` after it is the one**. Pictures are beside it
(`.png`): the card's, what it should be, and in step 13 the software
rasterizer's.

The kernel's log says whether it was us, also after a restart:

```sh
journalctl -k -b    | grep -i 'xe 0000'     # -b -1: the boot before
```

| It says                               | which means                                                  |
| ------------------------------------- | ------------------------------------------------------------ |
| `Engine reset: engine_class=rcs`      | the card has thrown something off its engine                 |
| `Timedout job: ... in card [PID]`     | our program's batch didn't end (`card` is its name)          |
| `Timedout job: ... in kwin_wayland`   | the desktop's own went with it, or it's a fault of its own   |
| `Xe device coredump has been created` | what the card was doing is kept, for an hour or until a boot |
| `trying reset`, `reset done`          | all of the graphics part was reset: others lost work         |
| `has declared device ... as wedged`   | it's given up until the next boot                            |

Keep the dump, if there is one; it says which instruction it stood at:

```sh
sudo cp /sys/class/drm/card0/device/devcoredump/data ~/xe2-hang.txt
$XE2_MESA/build/src/intel/tools/aubinator_error_decode ~/xe2-hang.txt
```

After a hang there's a file `HUNG` in `~/.cache/jsos-staged/xe2-card`, and
nothing's run until it's deleted: first somebody has to know why. It's there
from a run's first batch on, and only goes when the run comes to its own end. So
it's there as well if the computer had to be switched off, or the runner was
killed; the log it names says at which job.

A **wrong picture** isn't a hang. What came back is kept (`ID.back`), and the
job, its shaders and the state's facts are in `jobs/ID.json`. `run.sh --go-on`
goes on from its step, and says what else is wrong: whether Mesa's code is, too,
above all.

## The times

A frame of step 14 has a pass more before each of its own: the same draws, with
the same things bound, onto targets that nobody looks at, without blending or
depth. Each draw is done once, and then up to 512 times between two looks at the
card's clock, so that it's kept busy. The frame itself is drawn as ever after
that, and has to be right. A job is run five times; the shortest counts.

They're good for telling ours from Mesa's, and one version of a shader from the
next. For how long a frame of DOOM takes they're too kind: the scenes are small,
and so is what the caches have to hold.

Mesa's loops count their turns as ours do (`turns` of `yardstick/glsl.ts`), so
both pay for it. Two of its shaders aren't sent, and have ours in their place:
`lamplight` (it has constants in memory, which the state can't give it) and
`first` for one sample (it has a sample mask, which must not be there then).

## What's sent, and what isn't

`prove.mjs` makes the jobs, and each batch has to get through this before it is
one, by the bytes that are sent later (`run.mjs` compares their SHA-256):

- Mesa's decoder reads it, and `state/judge.mjs` finds nothing missing or
  leading nowhere.
- Every shader with a loop counts its turns and ends after 4096, ours and
  Mesa's; no picture here needs more than some 1700. Whether it does is tried:
  the same code, but for 128 turns, has to end with nothing, ones, anything or
  boxes in a circle in its buffers. Mesa's constants in memory are refused, and
  its sample masks for one sample.
- The simulated card (`simulated.ts`) draws it, vertices, triangles, pixels,
  blending and all, by the simulated EU, which mustn't find a fault; no thread
  may take more than two million instructions.
- Where texels are in tiles is known from a model of them that has nothing to do
  with ours, and is held against Mesa's (`state/tiles.mjs`). A copy has to come
  out as it does there, to the last byte: also those beside what's copied, which
  have to be as they were. No picture with several samples is copied: the device
  doesn't, either.
- What the HAL draws there has to be what WGSL's text says (`judge/`), and what
  two compilers make of a shader has to be the same.
- Every shader the desktop has is in some job, or `prepare` fails.

And on the way to the card: the program is told by the kernel to end when
whoever started it does, ends itself after 20 s whatever it waits for, and
gives a batch 8 s; Linux's driver gives up on one after 5 s. When it ends, in
whatever way, the driver takes off the card what it had there.

If anything of the compiler, the device, the HAL, the compositor or the tests
changes, the jobs have to be prepared again: `run.sh` refuses the old ones.

How much may be off: whole numbers nothing, but for what's a float's bits;
colors two of 255 steps; and as many pixels as change on the simulated card
when the math unit is off in the last place, three times over, plus 1 to 3 %
for edges, which the card has at 256ths of a pixel.

## The files

| File                                  | What                                                                 |
| ------------------------------------- | -------------------------------------------------------------------- |
| `run.sh`, `run.mjs`                   | the run: steps in order, the log, what's compared, when it stops     |
| `result.mjs`                          | what's said at the end                                               |
| `card.c`                              | runs one job: an address space, a low-priority queue, a time limit   |
| `linux.c`                             | the real card, and `CARD-OK`: all that opens `/dev/dri`              |
| `allowed.c`                           | what counts as a yes, for the real one and the stand-in              |
| `stand-in.c`, `stand-in.mjs`          | in its place, a driver that checks each call, and the simulated card |
| `prepare.mjs`, `prove.mjs`, `job.mjs` | jobs: made, tried, written down                                      |
| `steps.mjs`, `small.mjs`              | what the steps are, and the small shaders                            |
| `timing.mjs`                          | has a frame's draws timed                                            |
| `simulated.ts`                        | the card, as far as our batches go                                   |
| `compare.mjs`, `picture.mjs`          | right or wrong, and pictures for people                              |
| `card.test.mjs`                       | tests of all that, also of what goes wrong; it can't reach a card    |

The card program's environment has nothing that could lead it elsewhere, and
the stand-in's isn't linked with anything that opens a device. Where `bwrap`
is there, `prepare` and `stand-in` run without `/dev/dri` besides.
