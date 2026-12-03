const DEFAULT_PLAYERS = [
  ['Virat Kohli', 'Batter', 200, 95], ['Rohit Sharma', 'Batter', 200, 94], ['Babar Azam', 'Batter', 200, 93], ['Travis Head', 'Batter', 200, 94], ['Shubman Gill', 'Batter', 200, 94],
  ['Suryakumar Yadav', 'Batter', 200, 96], ['Yashasvi Jaiswal', 'Batter', 150, 93], ['Harry Brook', 'Batter', 150, 91], ['Joe Root', 'Batter', 150, 92], ['Steve Smith', 'Batter', 150, 91],
  ['Ruturaj Gaikwad', 'Batter', 100, 89], ['Rinku Singh', 'Batter', 100, 90], ['Shreyas Iyer', 'Batter', 150, 91], ['Faf du Plessis', 'Batter', 100, 88], ['David Miller', 'Batter', 150, 91],
  ['Aiden Markram', 'Batter', 100, 88], ['Kane Williamson', 'Batter', 150, 91], ['Glenn Phillips', 'Batter', 150, 90], ['Dawid Malan', 'Batter', 100, 86], ['Shai Hope', 'Batter', 100, 88],
  ['Shimron Hetmyer', 'Batter', 100, 87], ['Pathum Nissanka', 'Batter', 100, 87], ['Charith Asalanka', 'Batter', 100, 86], ['Ibrahim Zadran', 'Batter', 100, 87], ['Sai Sudharsan', 'Batter', 100, 89],
  ['Tilak Varma', 'Batter', 150, 91], ['Dewald Brevis', 'Batter', 100, 87], ['Abhishek Sharma', 'Batter', 200, 93], ['Devon Conway', 'Batter', 100, 89], ['David Warner', 'Batter', 150, 92],
  ['Nitish Rana', 'Batter', 100, 85], ['Rahul Tripathi', 'Batter', 100, 84], ['Prithvi Shaw', 'Batter', 100, 83], ['Mayank Agarwal', 'Batter', 100, 84], ['Manish Pandey', 'Batter', 100, 82],
  ['Jasprit Bumrah', 'Bowler', 200, 99], ['Rashid Khan', 'Bowler', 200, 98], ['Mitchell Starc', 'Bowler', 200, 96], ['Pat Cummins', 'Bowler', 200, 96], ['Kagiso Rabada', 'Bowler', 200, 95],
  ['Shaheen Afridi', 'Bowler', 200, 95], ['Trent Boult', 'Bowler', 200, 95], ['Jofra Archer', 'Bowler', 150, 92], ['Mohammed Shami', 'Bowler', 150, 94], ['Arshdeep Singh', 'Bowler', 150, 92],
  ['Kuldeep Yadav', 'Bowler', 150, 94], ['Yuzvendra Chahal', 'Bowler', 150, 92], ['Mohammed Siraj', 'Bowler', 150, 91], ['Adam Zampa', 'Bowler', 150, 91], ['Josh Hazlewood', 'Bowler', 150, 94],
  ['Nathan Lyon', 'Bowler', 100, 89], ['Mark Wood', 'Bowler', 150, 91], ['Adil Rashid', 'Bowler', 150, 90], ['Reece Topley', 'Bowler', 100, 87], ['Haris Rauf', 'Bowler', 150, 91],
  ['Naseem Shah', 'Bowler', 150, 91], ['Abrar Ahmed', 'Bowler', 100, 88], ['Lockie Ferguson', 'Bowler', 150, 90], ['Matt Henry', 'Bowler', 150, 91], ['Tabraiz Shamsi', 'Bowler', 100, 87],
  ['Maheesh Theekshana', 'Bowler', 100, 88], ['Matheesha Pathirana', 'Bowler', 150, 92], ['Fazalhaq Farooqi', 'Bowler', 100, 88], ['Mujeeb Ur Rahman', 'Bowler', 100, 89], ['Noor Ahmad', 'Bowler', 150, 91],
  ['T Natarajan', 'Bowler', 100, 88], ['Bhuvneshwar Kumar', 'Bowler', 100, 90], ['Avesh Khan', 'Bowler', 100, 87], ['Varun Chakravarthy', 'Bowler', 150, 92], ['Sandeep Sharma', 'Bowler', 100, 88],
  ['Ravindra Jadeja', 'All-rounder', 200, 98], ['Hardik Pandya', 'All-rounder', 200, 97], ['Ben Stokes', 'All-rounder', 200, 96], ['Andre Russell', 'All-rounder', 200, 97], ['Sunil Narine', 'All-rounder', 200, 98],
  ['Sam Curran', 'All-rounder', 150, 92], ['Axar Patel', 'All-rounder', 150, 94], ['Cameron Green', 'All-rounder', 200, 93], ['Glenn Maxwell', 'All-rounder', 200, 94], ['Mitchell Marsh', 'All-rounder', 150, 91],
  ['Sikandar Raza', 'All-rounder', 150, 90], ['Mohammad Nabi', 'All-rounder', 150, 89], ['Shakib Al Hasan', 'All-rounder', 150, 94], ['Mehidy Hasan Miraz', 'All-rounder', 100, 88], ['Washington Sundar', 'All-rounder', 100, 89],
  ['Azmatullah Omarzai', 'All-rounder', 150, 91], ['Rachin Ravindra', 'All-rounder', 150, 93], ['Daryl Mitchell', 'All-rounder', 150, 92], ['Romario Shepherd', 'All-rounder', 100, 88], ['Shadab Khan', 'All-rounder', 150, 90],
  ['MS Dhoni', 'Wicketkeeper', 200, 96], ['Rishabh Pant', 'Wicketkeeper', 200, 97], ['Jos Buttler', 'Wicketkeeper', 200, 97], ['Quinton de Kock', 'Wicketkeeper', 200, 95], ['Sanju Samson', 'Wicketkeeper', 200, 95],
  ['KL Rahul', 'Wicketkeeper', 150, 94], ['Nicholas Pooran', 'Wicketkeeper', 200, 96], ['Phil Salt', 'Wicketkeeper', 150, 94], ['Ishan Kishan', 'Wicketkeeper', 150, 92], ['Heinrich Klaasen', 'Wicketkeeper', 200, 98],
  ['Jonny Bairstow', 'Wicketkeeper', 150, 91], ['Alex Carey', 'Wicketkeeper', 100, 89], ['Josh Inglis', 'Wicketkeeper', 150, 92], ['Rahmanullah Gurbaz', 'Wicketkeeper', 150, 90], ['Litton Das', 'Wicketkeeper', 100, 88],
  ['Kusal Mendis', 'Wicketkeeper', 100, 89], ['Mushfiqur Rahim', 'Wicketkeeper', 100, 90], ['Ryan Rickelton', 'Wicketkeeper', 100, 89], ['Dhruv Jurel', 'Wicketkeeper', 100, 89], ['Jitesh Sharma', 'Wicketkeeper', 100, 88]
];

const DEFAULT_TEAMS = Array.from({ length: 10 }, (_, i) => ({
  name: `Team ${i + 1}`,
  shortCode: `T${i + 1}`,
  colorIndex: i
}));

module.exports = { DEFAULT_PLAYERS, DEFAULT_TEAMS };
