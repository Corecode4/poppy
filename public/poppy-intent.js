// A small, domain-trained language classifier. Unknown phrases fall back to the intake dialogue.
const examples = {
  report: [
    'cold air blows from the heater', 'water is pouring under the kitchen sink', 'the radiator never gets warm',
    'the fuse keeps tripping', 'the key card will not unlock our door', 'the room was never cleaned',
    'loud music keeps us awake', 'the toilet is running all night', 'the ceiling is dripping',
    'there is no hot water', 'my washing machine will not start', 'there is mould in the bathroom',
    'die heizung bleibt kalt', 'der wasserhahn tropft', 'die steckdose funktioniert nicht',
    'el baño está inundado', 'la llave de la habitación no funciona', 'la climatisation ne marche pas'
  ],
  status: [
    'do we have an eta for the repair', 'did they say when they are getting here',
    'has anyone looked at my complaint yet', 'how long until the repair is finished',
    'has the plumber been assigned', 'is the team on its way', 'are they coming this evening',
    'where are we with this request', 'can i check what is happening with my report',
    'wann kommt der techniker', 'wie ist der stand meiner meldung', 'cuando viene el técnico',
    'où en est ma demande'
  ],
  message: [
    'could you ask them to knock twice', 'please pass this along to the repair team', 'can you relay a note for me',
    'could you let them know to use the side entrance', 'would you ask them to bring a spare',
    'say to the plumber that someone will be home', 'please tell them i am stepping away',
    'kannst du dem handwerker etwas ausrichten', 'sag dem techniker bitte er soll klingeln',
    'puedes avisar al técnico', 'prévenez le technicien s’il vous plaît'
  ],
  clarify: [
    'something is wrong', 'it seems broken here', 'it is not right', 'there is a problem here',
    'we have an issue', 'i need help with my room', 'something stopped working', 'there is a problem',
    'etwas stimmt nicht', 'ich habe ein problem im zimmer', 'algo va mal aquí', 'il y a un problème'
  ],
  help: [
    'how does this service work', 'what can you help me with', 'who am i speaking to',
    'are you a real person', 'what do you do here', 'what is this app for',
    'what kind of help do you offer', 'can i report maintenance here',
    'was kannst du für mich tun', 'bist du ein mensch', 'en qué puedes ayudarme', 'que peux tu faire'
  ]
};

function features(text) {
  const words = text.normalize('NFKC').toLowerCase().match(/[\p{L}]+/gu) || [];
  return new Set(words.flatMap((word,index) => index ? [word, words[index-1]+' '+word] : [word]));
}

const classes = Object.entries(examples).map(([label,samples]) => {
  const counts = new Map();
  for (const sample of samples) for (const feature of features(sample)) counts.set(feature,(counts.get(feature) || 0)+1);
  return { label, counts, documents:samples.length };
});
const vocabulary = new Set(classes.flatMap(({counts}) => [...counts.keys()]));

export function classifyIntent(text) {
  const known = [...features(text)].filter(feature => vocabulary.has(feature));
  if (known.length < 2) return '';
  const scores = classes.map(({label,counts,documents}) => ({
    label, score: known.reduce((sum,feature) => sum+Math.log((1+(counts.get(feature) || 0))/(documents+2)),0)
  })).sort((a,b)=>b.score-a.score);
  return scores[0].score-scores[1].score>=1.1 ? scores[0].label : '';
}
