/**
 * What people say. A line is a sound (heard through the space map, like a shout but quieter)
 * and a speech bubble over the speaker's head in the renderer.
 *
 * Line kinds name what a line is for; the words are picked from `LINES` (a scenario can supply
 * its own). Loudness is relative to a shout (1): a polite "excuse me" carries a few metres, a
 * complaint across a corridor, an order further still.
 */

export type LineKind =
  /** Asking to get past, first time. */
  | 'ask'
  /** Asking again, louder. */
  | 'askAgain'
  /** Complaining at whoever is in the way. */
  | 'complain'
  /** Complaining at the back of a queue, not knowing why it isn't moving. */
  | 'queueComplain'
  /** Making room when asked. */
  | 'giveWay'
  /** Making room grudgingly. */
  | 'grudging'
  /** Telling people to move (someone with authority). */
  | 'order'
  /** Telling the player to move. */
  | 'orderPlayer'
  /** Doing as told. */
  | 'comply'
  /** Giving up and going another way (said half to themselves). */
  | 'goRound'
  /** Off to fetch someone with authority. */
  | 'fetch'
  /** Telling someone with authority about it. */
  | 'report'
  // A confrontation (src/social/confrontation.ts): the person with authority...
  /** Telling someone to do something. */
  | 'instruct'
  /** ...again. */
  | 'repeat'
  /** Bringing the temperature down. */
  | 'calm'
  /** Offering a way out that saves face. */
  | 'wayOut'
  /** Asking for a word in private. */
  | 'privateWord'
  /** Telling everyone else to carry on. */
  | 'audienceAway'
  | 'warn'
  | 'sanction'
  /** Sending them out. */
  | 'sendOut'
  /** Calling someone more senior. */
  | 'callSenior'
  // ...and the person told.
  /** Stalling ("Why?"). */
  | 'stall'
  | 'answerBack'
  | 'refuse'
  /** Doing it, with a muttered comment. */
  | 'mutter'
  /** Walking off. */
  | 'stormOff'
  /** Going, as told, slowly. */
  | 'go'
  // People watching.
  | 'whisper'
  /** The "ooh" when it erupts. */
  | 'ooh'
  /** Told to sit back down. */
  | 'sitDown'
  /** Told to walk on. */
  | 'moveAlong'
  /** Someone with authority coming across it ("Everything alright?"). */
  | 'whatsUp'
  /** Pushing through a jam. */
  | 'pushThrough'
  // A fight (src/social/scuffle.ts, spectators.ts): the two in it...
  /** Words, squaring up. */
  | 'fightWords'
  | 'squareUp'
  /** Backing off. */
  | 'backDown'
  // ...the crowd...
  /** The shout that brings people running. */
  | 'fightShout'
  | 'chant'
  /** Backing a friend in it. */
  | 'egg'
  /** Stepping in. */
  | 'intervene'
  /** Running to get someone with authority. */
  | 'fetchHelp'
  // ...and someone with authority.
  /** Sending the crowd away. */
  | 'disperseCrowd'
  /** Pulling them apart. */
  | 'separate'
  // The player.
  /** Hello back to the player (E on someone with nothing else to do about them). */
  | 'greet'
  // Passing in the street (src/social/encounters.ts).
  /** Hello to someone they know. */
  | 'hello'
  /** Friends stopped to talk. */
  | 'chat'
  | 'chatBye'
  /** A friend passing who is in a hurry. */
  | 'cantStop'
  /** Someone approaching passers-by: the pitch. */
  | 'canvass'
  /** ...and the answer of most. */
  | 'noThanks'
  // Behaviours (src/social/behaviours.ts): a rule's own words, said or shouted.
  | 'remark'
  | 'yell'
  // Being annoyed at someone (src/social/agitation.ts): what they say, by what set it off...
  /** Stared at. */
  | 'staredAt'
  /** Someone standing too close. */
  | 'tooClose'
  /** Followed. */
  | 'followed'
  /** Walked into. */
  | 'bumped'
  /** Walked into someone themselves. */
  | 'sorry'
  /** Being filmed. */
  | 'filmed'
  /** Someone with a weapon. */
  | 'putItDown'
  /** Someone behaving oddly (shouting at nobody). */
  | 'weird'
  // ...as it builds...
  /** Squaring up: turned square, stepping in. */
  | 'confront'
  /** A push, and what goes with it. */
  | 'backOff'
  /** The last word before a push. */
  | 'warnOff'
  /** Leaving it, under their breath. */
  | 'mutterOff'
  /** A friend stepping in beside them. */
  | 'backup'
  /** Whoever annoyed them walking off. */
  | 'walkAway'
  // ...and an apology.
  | 'apologyOk'
  | 'apologyNo'
  // Small moments (src/events/moments.ts).
  /** Something dropped, or a trip. */
  | 'oops'
  /** To someone who tripped or dropped something. */
  | 'allRight'
  /** For help, a door held, directions. */
  | 'thanks'
  /** Asking a stranger the way... */
  | 'askWay'
  /** ...and the answer. */
  | 'showWay'
  /** Asking a stranger to take a photo... */
  | 'askPhoto'
  /** ...and yes. */
  | 'photoOk'
  /** Running late, for a bus or train. */
  | 'late'
  /** Holding a door for someone. */
  | 'afterYou';

export const LINES: Record<LineKind, readonly string[]> = {
  ask: ['Excuse me.', 'Sorry, can I get past?', 'Excuse me, please.'],
  askAgain: ['Excuse me!', 'Can I get past, please?', 'Sorry — excuse me!'],
  complain: ['Oh, come on.', 'Can you move?', 'Seriously?', 'Some of us need to get past.'],
  queueComplain: ["What's the hold-up?", "Why aren't we moving?", "What's going on up there?"],
  giveWay: ['Oh, sorry.', 'Go on.', 'Sorry!'],
  grudging: ['Alright, alright.', 'Fine.', 'Calm down.'],
  order: ["You're blocking the way. Move along, please.", 'Come on, keep it moving.', 'Move, please. People need to get past.'],
  orderPlayer: ["You're in the way. Move, please."],
  comply: ['OK, OK.', "We're going.", 'Sorry.'],
  goRound: ["Forget it, I'll go round.", 'This way, then.'],
  fetch: ["I'll go and get someone.", "Right, I'm getting someone."],
  report: ["Someone's blocking the way back there. Can you come?", "There are people in the way and they won't move."],
  instruct: ['Put that away, please.', 'Can you stop that, please?'],
  repeat: ["I've asked you once.", "I'm not going to ask again."],
  calm: ["OK. Let's not make this a big thing.", "I'm not shouting at you. Just listen."],
  wayOut: ["Put it away and we'll say no more about it.", "Just do it and we'll move on."],
  privateWord: ['Can I have a word? Over here.', 'Come and talk to me for a second.'],
  audienceAway: ['Everyone else, carry on, please.', 'Nothing to see. Back to what you were doing.'],
  warn: ["That's a warning.", 'This is your last warning.'],
  sanction: ["Right. You'll be staying behind.", "That's a sanction. We'll talk about it later."],
  sendOut: ['Out. Now.', 'Outside, please. Now.'],
  callSenior: ["I'm getting someone.", 'Can someone fetch help, please?'],
  stall: ['Why?', "What? I wasn't doing anything.", 'In a minute.'],
  answerBack: ["Why are you always picking on me?", "Everyone else is doing it!", "You can't make me."],
  refuse: ['No.', "I'm not doing that."],
  mutter: ['Fine. Whatever.', 'This is so unfair.'],
  stormOff: ["Fine, I'm going!", "Whatever. I'm out of here."],
  go: ['Fine.', "I'm going, I'm going."],
  whisper: ['Oh my god.', "Someone's in trouble.", 'Did you see that?'],
  ooh: ['Ooooh!', 'Oooh.'],
  sitDown: ['Sit down, please.', 'Back in your seat.'],
  moveAlong: ['Move along, please. Nothing to see.', 'Keep walking, please.'],
  whatsUp: ["What's happened here?", 'Everything alright?'],
  greet: ['Alright?', 'Hi.', 'Hiya.', 'Hey.'],
  hello: ['Morning.', 'Morning!', 'Hi.', 'Hiya.', 'Alright?'],
  chat: ['How are you doing?', 'Good weekend?', 'Busy day?', 'Not bad, not bad.', 'Same as ever.', "You're early!", "Did you hear about the roadworks?", 'How was the holiday?'],
  chatBye: ["Right, I'd better go.", 'See you later!', 'Anyway, catch you later.'],
  cantStop: ["Can't stop, I'm late!", 'Morning! Running late!'],
  canvass: ['Got a minute?', 'Morning! Have you got a minute?', 'Can I tell you about our campaign?'],
  noThanks: ['Sorry, in a rush.', 'Not today, thanks.', 'No, thanks.'],
  remark: ['What was that?', 'Did you hear that?'],
  yell: ['Watch out!', 'Run!'],
  pushThrough: ['Excuse me!', 'Coming through.', 'Sorry, sorry.', 'Can I just get through?', 'Move up a bit!'],
  fightWords: ["What's your problem?", 'Say that again!', 'What did you just say?'],
  squareUp: ['Go on then!', 'You want to go?', 'Come on then!'],
  backDown: ["Forget it. You're not worth it.", "Whatever. I'm done."],
  fightShout: ['FIGHT!', 'FIGHT! FIGHT!'],
  chant: ['Fight! Fight! Fight!', 'Go on!', 'Ooooh!'],
  egg: ["Don't take that!", "You've got this!", 'Go on!'],
  intervene: ["Leave it! It's not worth it.", 'Stop! Come on, leave it.', 'Get off them!'],
  fetchHelp: ["Quick, there's a fight!", "Come quick, they're fighting!"],
  disperseCrowd: ['Everyone, move on. Now.', 'Move! Everyone, go!'],
  separate: ["Stop! That's enough!", 'Both of you, stop it now!'],
  staredAt: ['Can I help you?', 'What are you looking at?', 'Something wrong?', 'Do I know you?'],
  tooClose: ['Do you mind?', 'Bit close, mate.', 'Can you give me some space?', 'Excuse me?'],
  followed: ['Are you following me?', "Why are you following me?", 'Can I help you?'],
  bumped: ['Watch it!', 'Oi! Careful!', "Look where you're going!", 'Excuse me!'],
  sorry: ['Sorry!', 'Oh, sorry.', 'Sorry, my fault.'],
  filmed: ["Don't film me.", 'Put the phone away.', 'Are you filming me?'],
  putItDown: ['Put that down!', 'Whoa, whoa. Easy.', 'Put it down, mate.'],
  weird: ["What's wrong with you?", 'Alright, calm down.'],
  confront: ['Got a problem?', 'What is your problem?', 'You want something?', 'Have we got an issue here?'],
  backOff: ['Back off!', 'Get away from me!', 'I said back off!'],
  warnOff: ["I'm warning you.", "Don't.", 'Last chance. Walk away.'],
  mutterOff: ['Unbelievable.', 'Weirdo.', 'Right. OK.', "I'm not doing this."],
  backup: ['Is there a problem here?', "What's going on?", 'Everything alright?'],
  walkAway: ['Yeah, keep walking.', "That's what I thought.", 'Go on, off you go.'],
  apologyOk: ['Fine. Just leave it.', "It's alright.", "OK. No worries."],
  apologyNo: ['Yeah, whatever.', "Just go away.", 'Sure you are.'],
  oops: ['Whoops!', 'Oh no.', 'Oh, great.', 'Argh!'],
  allRight: ['You alright?', 'Careful!', 'Are you OK?'],
  thanks: ['Thanks!', 'Thank you.', 'Cheers.', 'Thanks so much.'],
  askWay: ['Excuse me, do you know the way to the station?', 'Sorry, which way is the high street?', 'Excuse me, is there a chemist round here?'],
  showWay: ["It's just down there, on the left.", 'Straight on, then right at the lights.', "Sorry, I'm not from round here."],
  askPhoto: ['Sorry, would you mind taking a photo of us?', 'Could you take one of me? Thanks!'],
  photoOk: ['Sure. Say cheese!', 'Of course. One, two, three...'],
  late: ["I'm going to miss it!", 'Wait! Hold on!', 'No no no no...'],
  afterYou: ['After you.', 'Got it.', 'There you go.'],
};

/**
 * Everyday courtesies in a crowd ("Excuse me", "Sorry!", "Go on"): said all the time, voiced now
 * and then. Within `SPEECH_PARAMS.courtesyRadius` of one that was just voiced, or by someone who
 * voiced one a moment ago, they're still said (whoever they're said to reacts) but go unheard
 * by the viewer: no bubble. A knot of people squeezing past says "excuse me" once, not ten times.
 */
export const COURTESY: ReadonlySet<LineKind> = new Set<LineKind>(['ask', 'askAgain', 'giveWay', 'grudging', 'pushThrough', 'comply', 'sorry']);

export const SPEECH_PARAMS = {
  /** Courtesies voiced at most one per this radius (m)... */
  courtesyRadius: 6,
  /** ...per this many seconds. */
  courtesyGap: 4,
  /** And at most one per person per this many seconds. */
  courtesySelf: 8,
};

/** How loud each kind is said (a shout is 1). */
export const LOUDNESS: Record<LineKind, number> = {
  ask: 0.25,
  askAgain: 0.4,
  complain: 0.45,
  queueComplain: 0.45,
  giveWay: 0.2,
  grudging: 0.25,
  order: 0.8,
  orderPlayer: 0.8,
  comply: 0.25,
  goRound: 0.15,
  fetch: 0.2,
  report: 0.3,
  instruct: 0.45,
  repeat: 0.55,
  calm: 0.3,
  wayOut: 0.3,
  privateWord: 0.3,
  audienceAway: 0.6,
  warn: 0.65,
  sanction: 0.7,
  sendOut: 0.9,
  callSenior: 0.7,
  stall: 0.35,
  answerBack: 0.75,
  refuse: 0.6,
  mutter: 0.2,
  stormOff: 0.8,
  go: 0.3,
  whisper: 0.08,
  ooh: 0.35,
  sitDown: 0.55,
  moveAlong: 0.55,
  whatsUp: 0.45,
  greet: 0.25,
  hello: 0.3,
  chat: 0.25,
  chatBye: 0.3,
  cantStop: 0.4,
  canvass: 0.45,
  noThanks: 0.25,
  remark: 0.4,
  yell: 0.85,
  pushThrough: 0.3,
  fightWords: 0.8,
  squareUp: 0.85,
  backDown: 0.6,
  fightShout: 1,
  chant: 0.7,
  egg: 0.6,
  intervene: 0.7,
  fetchHelp: 0.6,
  disperseCrowd: 1,
  separate: 1,
  staredAt: 0.45,
  tooClose: 0.35,
  followed: 0.5,
  bumped: 0.5,
  sorry: 0.2,
  filmed: 0.45,
  putItDown: 0.85,
  weird: 0.4,
  confront: 0.7,
  backOff: 0.85,
  warnOff: 0.6,
  mutterOff: 0.15,
  backup: 0.55,
  walkAway: 0.6,
  apologyOk: 0.3,
  apologyNo: 0.3,
  oops: 0.35,
  allRight: 0.35,
  thanks: 0.25,
  askWay: 0.3,
  showWay: 0.3,
  askPhoto: 0.3,
  photoOk: 0.3,
  late: 0.5,
  afterYou: 0.25,
};

/** A line someone said. */
export interface SpeechLine {
  /** World clock time it was said. */
  t: number;
  /** Who said it (agent index). */
  agent: number;
  /** Their record id (stable identity, for the renderer). */
  record: number;
  kind: LineKind;
  text: string;
  /** Loudness, a shout being 1. */
  loud: number;
  /** Who it was said to: an agent index, -2 the player, -1 nobody in particular. */
  to: number;
  /** Said, but not voiced as a bubble (a courtesy just like one said nearby: see COURTESY). */
  quiet?: boolean;
}

/** What the renderer needs to show a bubble. */
export interface SpeechBubble {
  record: number;
  text: string;
  loud: number;
}
