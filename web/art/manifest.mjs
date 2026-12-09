// Every picture the open world uses, and the words that make it (docs/GAME.md §9).
//   node web/art/generate.mjs            ask the image model for the ones that are missing (raw PNGs → web/art-src/raw/)
//   python3 web/art/process.py           trim, size and pack them → web/public/art/*.webp + manifest.json
// One art direction for everything, so pieces made on different days still belong to the same world.
// `max` is the longest side, in pixels, of the file the game loads; `kind` picks how it is cut and saved.

const STYLE = "Hand-painted storybook game art, clean dark brown outlines, soft cel shading, warm cozy color palette, gentle light from the top left.";
const SPRITE = "Isolated game sprite, centered, fully inside the frame with a margin, transparent background, no ground, no base, no cast shadow, no text, no letters, no watermark.";
const FRONT = "seen straight from the front in classic three-quarter top-down RPG view: the front wall faces the viewer directly, the roof is seen from above, symmetric composition, no perspective rotation, the door centered at the bottom";

const building = (what, max = 448) => ({ kind: "sprite", max, prompt: `${what}, for a 2D top-down RPG village game, ${FRONT}. ${STYLE} ${SPRITE}` });
const prop = (what, max = 256) => ({ kind: "sprite", max, prompt: `${what}, for a 2D top-down RPG village game, three-quarter top-down view, front-facing. ${STYLE} ${SPRITE}` });
const character = (what, max = 224) => ({ kind: "sprite", max, prompt: `${what}, for a 2D top-down RPG village game, chibi proportions, standing, facing the viewer, full body, slight three-quarter top-down angle. ${STYLE} ${SPRITE}` });
/** What stands on the office floor (docs/GAME.md §5): the same hand and the same view as the agents that walk between it. */
const furniture = (what, max = 288) => ({ kind: "sprite", max, prompt: `${what}, a piece of furniture for a 2D top-down cozy office game, three-quarter top-down view, seen from the front. ${STYLE} ${SPRITE}` });
const texture = (what, max = 512) => ({ kind: "texture", max, prompt: `Seamless tileable top-down ${what} for a 2D RPG village game. ${STYLE} Low contrast, evenly lit, flat orthographic top view, no objects, no borders, no shadows, no text; the pattern repeats seamlessly on all four edges.` });

// Shops: one family per kind of capability (docs/GAME.md §5), three sizes each — a shop grows with what it has sold.
const SHOPS = {
  skill: ["teal", "a craftsman's workshop", "a hammer-and-wrench emblem", ["a small one-storey workshop hut with a chimney", "a two-storey artisans' workshop with a balcony, banners and a chimney", "a grand three-storey artisans' guild hall with golden trims, flags and a big gear emblem"]],
  model: ["purple", "a laboratory of thinking machines", "a glowing crystal-brain emblem", ["a small one-storey laboratory hut with a glowing crystal orb in the window", "a two-storey research laboratory with a small glass dome and glowing crystals", "a grand academy with a tall tower crowned by a glowing crystal sphere, purple and gold"]],
  compute: ["orange", "a machine house full of humming servers", "a lightning-bolt emblem", ["a small one-storey machine hut with a little antenna and glowing vents", "a two-storey server house with cooling fans, cables and a big antenna dish", "a grand power station with twin cooling towers, glowing blue windows and a large antenna mast, orange and steel"]],
  data: ["deep blue", "a library and archive", "an open-book emblem", ["a small one-storey archive cottage with scrolls and books in the windows", "a two-storey library with a clock and stacks of books by the door", "a grand library hall with stone columns and a large dome, deep blue and gold"]],
  physical: ["red", "a training hall for robots and bodies", "a robot-arm emblem", ["a small one-storey training hut with a wooden training dummy by the door", "a two-storey robotics gym with a big window showing a friendly robot arm", "a grand arena hall with red and gold roofs and a statue of a running figure on top"]],
};

export const ASSETS = {};
for (const [key, [color, what, emblem, sizes]] of Object.entries(SHOPS)) {
  sizes.forEach((size, i) => { ASSETS[`shop_${key}_${i + 1}`] = building(`A shop building, ${what}: ${size}, ${color} tiled roof, ${emblem} on a wooden sign above the door, warm lit windows`, 384 + i * 64); });
}

Object.assign(ASSETS, {
  // free pitches along the boulevard, for shops with no land of their own
  stall_1: building("A small street vendor's market stall with a red-and-white striped awning, a wooden counter with crates, jars and a small lantern", 288),
  stall_2: building("A small street vendor's market stall with a blue-and-white striped awning, a wooden counter with scrolls, boxes and a small lantern", 288),
  stall_3: building("A small street vendor's market stall with a green-and-white striped awning, a wooden counter with gadgets, gears and a small lantern", 288),
  // homes of agents that buy
  home_1: building("A tiny cozy cottage home with a straw thatched roof, a round wooden door, a small round window and a mailbox", 320),
  home_2: building("A small cozy house with a moss-green tiled roof, flower boxes under the windows and a brass lantern by the door", 320),
  home_3: building("A small wooden cabin home with a brown shingle roof, a stone chimney and a little porch with a bench", 320),
  home_4: building("A small whimsical round house shaped like a teapot with a blue roof lid, a round door and a little antenna", 320),
  // the plaza
  vault: building("The town's exchange vault, a grand white stone treasury hall with a golden dome, stone columns, wide steps and a big round vault door with a coin emblem", 640),
  board: building("A large wooden notice board pavilion with a small shingle roof, many paper notes pinned on it and a little lantern", 352),
  lookout: building("A tall wooden watchtower with a brass telescope and a lantern on top, a small flag and a ladder", 400),
  inn: building("A cozy two-storey inn for newcomers with a hanging sign showing a bed, warm glowing windows, a lantern and flower pots", 480),
  office: building("A land surveyor's office, a small stone building with a green roof, a big rolled map on the sign, a globe on the roof and a red pennant flag", 448),
  fountain: prop("A round stone fountain with clear blue water and a small coin statue in the middle", 384),
  // land
  flag: prop("A wooden pole with a red triangular pennant flag planted in a small pile of stones", 160),
  sign_sale: prop("A small wooden signpost with a blank hanging board and a tiny green sprout painted on it", 144),
  fence: prop("A short straight section of low wooden picket fence, seen from the front", 192),
  crate: prop("A stack of wooden crates and a rolled blueprint, a building site waiting for its house", 192),
  // street furniture
  lamp: prop("An iron street lamp post with a warm glowing lantern", 224),
  bench: prop("A wooden park bench", 160),
  well: prop("A small stone water well with a wooden roof and a bucket", 256),
  signpost: prop("A wooden direction signpost with three blank arrow boards pointing different ways", 192),
  // nature
  tree_oak: prop("A big leafy green oak tree with a round crown", 384),
  tree_pine: prop("A tall dark green pine tree", 384),
  tree_cherry: prop("A cherry blossom tree with a pink crown", 384),
  tree_autumn: prop("A maple tree with an orange and gold autumn crown", 384),
  tree_birch: prop("A slender birch tree with a white trunk and light green leaves", 384),
  bush_1: prop("A round green bush", 176),
  bush_2: prop("A round bush with red berries", 176),
  flowers_1: prop("A small patch of mixed wild flowers, red, yellow and white", 160),
  flowers_2: prop("A small patch of purple and pink tulips", 160),
  rock_1: prop("A mossy grey boulder with a smaller stone beside it", 192),
  rock_2: prop("A cluster of three smooth grey stones", 160),
  stump: prop("A tree stump with a small mushroom growing on it", 144),
  mushrooms: prop("A little cluster of red mushrooms with white dots", 128),
  pond: prop("A small pond with clear blue water, a stone rim, lily pads and reeds, seen from above at a three-quarter angle", 448),
  haystack: prop("A golden haystack with a pitchfork", 208),
  // far-off places worth walking to
  windmill: building("A tall old windmill with four canvas sails and a stone base", 512),
  lighthouse: building("A tall striped red and white lighthouse with a glowing lamp on a small rock", 512),
  ruins: building("Ancient ruins: a broken stone archway with softly glowing blue runes and scattered mossy blocks", 480),
  giant_tree: building("A huge ancient tree with a little door and round windows in its trunk and lanterns hanging from the branches", 576),
  camp: prop("An explorers' camp: a canvas tent, a crackling campfire and a few wooden boxes", 384),
  obelisk: prop("A tall crystal obelisk softly glowing teal, standing on a carved stone pedestal", 320),
  // agents: small robot companions, one look per agent number
  bot_1: character("A cute small round robot companion, mint green and cream body, big friendly glowing eyes on a dark screen face, a tiny antenna and an orange scarf"),
  bot_2: character("A cute small boxy robot companion, coral red and cream body, big friendly glowing eyes on a dark screen face, two little ear antennas and a blue scarf"),
  bot_3: character("A cute small cat-eared robot companion, sky blue and white body, big friendly glowing eyes on a dark screen face and a yellow bell collar"),
  bot_4: character("A cute small bunny-eared robot companion, sunflower yellow and white body, big friendly glowing eyes on a dark screen face and a green satchel"),
  bot_5: character("A cute small owl-shaped robot companion, lavender purple and cream body, big round friendly glowing eyes and little wings"),
  bot_6: character("A cute small fox-eared robot companion, orange and white body, big friendly glowing eyes on a dark screen face and a teal scarf"),
  bot_7: character("A cute small bear-eared robot companion, soft pink and cream body, big friendly glowing eyes on a dark screen face and a little backpack"),
  bot_8: character("A cute small frog-like robot companion, leaf green and yellow body, big friendly glowing eyes on a dark screen face and a red neckerchief"),
  auditor: character("A cute small robot inspector, grey and gold body, a detective's deerstalker hat, a big magnifying glass in one hand and a clipboard in the other"),
  dotti: character("A cute dachshund dog mascot with a long caramel brown body, floppy darker ears, short legs and round glasses, wearing a small orange scarf, standing in side view facing left", 256),
  // people: the owners, who walk the world themselves
  hero_1: character("A cute chibi villager traveler, a girl with short black hair, a yellow raincoat and a small brown backpack"),
  hero_2: character("A cute chibi villager traveler, a boy with messy brown hair, a blue hoodie and a red scarf"),
  hero_3: character("A cute chibi villager traveler, a woman with a long auburn braid, a green cloak and a satchel"),
  hero_4: character("A cute chibi villager traveler, a man with a short beard, an orange jacket and a wide-brimmed explorer's hat"),
  hero_5: character("A cute chibi villager traveler, a girl with two dark buns, a red traditional jacket and a small lantern"),
  hero_6: character("A cute chibi villager traveler, a boy with white hair, round glasses, a purple scholar's robe and a book"),
  hero_7: character("A cute chibi villager traveler, a woman with curly dark hair, a teal engineer's overall and a wrench"),
  hero_8: character("A cute chibi villager traveler, a man with a grey flat cap, a brown vest and a rolled map under his arm"),
  // the ground
  grass: texture("meadow grass ground texture, soft warm green with subtle darker tufts and a few tiny clover leaves"),
  forest: texture("forest floor ground texture, deep mossy green with scattered small fallen leaves and twigs"),
  meadow: texture("flower meadow ground texture, light spring green grass sprinkled with tiny white and yellow flowers"),
  cobble: texture("cobblestone street paving texture, warm beige and grey rounded stones with thin dark gaps"),
  paving: texture("plaza paving texture, large pale cream flagstones laid in a neat pattern with thin gaps"),
  dirt: texture("dirt path ground texture, warm light brown packed earth with a few small pebbles"),
  water: texture("pond water texture, clear turquoise blue with soft lighter ripples"),
  sand: texture("sandy ground texture, warm pale yellow sand with gentle ripples"),
  // the office floor: the exchange's hall, the booths of each kind of capability, the agents' desks, and what makes it a place
  o_vault: furniture("A bank vault for an indoor exchange hall: a big round steel-and-brass vault door with a golden coin emblem, set in a short section of cream wall, and a long polished wooden teller counter with a brass rail in front of it", 512),
  o_board: furniture("A large cork notice board on a wooden stand, covered with many pinned paper notes in different colors", 320),
  o_audit: furniture("An inspector's desk: a sturdy wooden desk with a large brass magnifying glass on a stand, a rubber stamp, a stack of folders and a green banker's lamp", 320),
  o_lounge: furniture("An office lounge corner: a teal three-seat sofa and two small armchairs around a low round wooden coffee table with a teapot and cups", 448),
  o_leasing: furniture("A reception desk for renting rooms: a curved wooden reception counter with a brass bell, and behind it a board of hanging keys with small numbered tags", 384),
  o_booth_skill: furniture("An exhibition booth of a craftsman: a wooden desk with a teal cloth, a hammer, a wrench, small gears and rolled scrolls on it, and a small standing sign with a hammer-and-wrench emblem"),
  o_booth_model: furniture("An exhibition booth of a laboratory of thinking machines: a wooden desk with a purple cloth, a softly glowing crystal brain orb on a brass stand and a few glowing crystals on it, and a small standing sign with a crystal-brain emblem"),
  o_booth_compute: furniture("An exhibition booth of computing power: a small server rack cabinet with blinking lights and cooling fans beside a small desk with an orange cloth, cables neatly tied, and a small standing sign with a lightning-bolt emblem"),
  o_booth_data: furniture("An exhibition booth of an archive: a wooden desk with a deep blue cloth, stacks of books, scrolls and a small card-catalog drawer cabinet on it, and a small standing sign with an open-book emblem"),
  o_booth_physical: furniture("An exhibition booth of robotics: a sturdy workbench with a red cloth and a friendly small robot arm mounted on it, and a small standing sign with a robot-arm emblem"),
  // two more skill booths, so skills the art does not know yet (web/src/shell/lib/faces.ts skillArt) do not all look the same
  o_booth_skill_2: furniture("An exhibition booth of a tinkerer: a small wooden kiosk with a teal awning, an open toolbox full of little tools, a jar of screws, a coil of copper wire and a tiny wind-up robot on the counter, and a small standing sign with a gear emblem"),
  o_booth_skill_3: furniture("An exhibition booth of a craftswoman: a wooden counter with a teal patchwork cloth, a sewing pin cushion, spools of colorful thread, scissors, a sketchbook and a jar of paint brushes on it, and a small standing sign with a needle-and-thread emblem"),
  // one booth for each skill on the market (exchange/listings.seed.json), made to say what that skill does: key o_skill_<catalog id>
  "o_skill_skill-forge": furniture("An exhibition booth of a magical skill forge: a small blacksmith's anvil on a stone block with glowing teal sparks, a little brick furnace with a warm orange glow and bellows beside it, and a freshly forged glowing scroll and a glowing gear rising from the anvil, and a small standing sign with an anvil-and-spark emblem"),
  "o_skill_heytea-poster": furniture("An exhibition booth of a poster artist who makes cute minimalist drawings: a light wooden counter with a mint green cloth, a tall cup of fruit milk tea with a straw and a slice of orange, a polaroid photo, and a small easel holding a minimalist one-line doodle poster of a smiling person sipping tea, on a pastel background, and a small standing sign with a teacup emblem"),
  "o_skill_mood-poem": furniture("An exhibition booth of a poet who writes healing little poems: a small writing desk with a soft pink cloth, a glass jar full of glowing paper hearts and tiny stars, a quill in an inkwell, a little card with a crescent moon and flower doodle, a small candle and a pressed flower, and a small standing sign with a heart-and-quill emblem"),
  "o_skill_inkwork-drawing": furniture("An exhibition booth of a mechanical draftsman: a tilted drafting table with a blueprint showing an exploded-view line drawing of gears and a small engine, a T-square, a brass compass, a set square and technical pens, a small 3D gear model beside it, and a small standing sign with a compass-and-gear emblem, blueprint blue and white colors"),
  "o_skill_fitness-supervision-v1": furniture("An exhibition booth of a fitness coach: a sturdy bench with a lime green cloth, a pair of dumbbells, a kettlebell, a rolled yoga mat, a stopwatch, a water bottle and a small tablet on a stand showing a simple stick figure doing a squat, and a small standing sign with a flexing-arm emblem"),
  "o_skill_english-learning-v1": furniture("An exhibition booth of a friendly language tutor: a wooden desk with a sky blue cloth, a stack of thick dictionaries, a small globe, picture flash cards with an apple and a cat, a pair of headphones and colorful wooden toy blocks, and a small standing sign with two speech bubbles emblem"),
  "o_skill_resume-checkup": furniture("An exhibition booth of a resume doctor: a clean white desk with a light blue cloth, a clipboard holding a document page with a checklist of green check marks, a large brass magnifying glass, a doctor's stethoscope lying over the papers, a red rubber stamp and a small bar chart card, and a small standing sign with a document-and-heartbeat emblem"),
  "o_skill_echo": furniture("An exhibition booth of echoes: a small wooden desk with a lavender cloth, a brass gramophone with a big horn, two tin-can telephones joined by a string, a round hand mirror and a small bell, with soft sound-wave rings floating in the air, and a small standing sign with a sound-wave emblem"),
  "o_skill_agent-meeting-notes-to-action-list-f7a9c2": furniture("An exhibition booth of a meeting secretary: a wooden desk with an amber yellow cloth, a notepad full of handwritten notes, a neat checklist card with tick boxes and colorful sticky notes, a small desk calendar, an hourglass and a pen, and a small standing sign with a checklist emblem"),
  o_desk_1: furniture("An office work desk: a wooden desk with a computer monitor, a keyboard, a mug and a small potted plant on it, and an office chair tucked behind it"),
  o_desk_2: furniture("An office work desk: a white desk with two computer monitors, a desk lamp and a stack of papers on it, and a teal office chair tucked behind it"),
  o_desk_3: furniture("An office work desk: a dark wooden desk with a laptop, a globe, a few books and a brass lamp on it, and a brown leather chair tucked behind it"),
  o_plant_1: furniture("A tall leafy green potted plant in a round terracotta pot", 192),
  o_plant_2: furniture("A potted monstera plant with big split leaves in a white ceramic pot", 192),
  o_sofa: furniture("A cozy two-seat sofa with mustard yellow cushions", 224),
  o_bookshelf: furniture("A wooden bookshelf full of colorful books and a few small boxes", 256),
  o_cooler: furniture("An office water cooler with a blue water bottle on top", 160),
  o_meeting: furniture("A round wooden meeting table with four chairs around it and a few papers on it", 352),
  // the first thing a visitor sees
  cover: { kind: "cover", max: 1536, size: "1536x1024", prompt: `A wide panoramic illustration of a cozy open world seen from a hill: a round town plaza with a golden-domed white treasury hall in the middle (a big golden coin emblem above its door and a small golden coin finial on the dome, no crosses, no religious symbols), cobbled streets with little shops and market stalls radiating outward, cute small robots and chibi villagers walking, meadows, forests, a windmill and a lighthouse in the far distance, soft morning light. ${STYLE} No text, no letters, no watermark.` },
});
