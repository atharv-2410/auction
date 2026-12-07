const DEFAULT_PLAYERS = [
  ['Zomato', 'FoodTech', 1000, 92],
  ['Swiggy', 'FoodTech', 1000, 90],
  ['Flipkart', 'E-commerce', 1000, 95],
  ['Amazon', 'E-commerce', 1000, 98],
  ['Google', 'Technology', 1000, 99],
  ['Microsoft', 'Technology', 1000, 98],
  ['Apple', 'Electronics', 1000, 97],
  ['Netflix', 'Entertainment', 1000, 91],
  ['Uber', 'Mobility', 1000, 93],
  ['Tesla', 'Automobile', 1000, 96],
  ['PhonePe', 'FinTech', 1000, 94],
  ['Paytm', 'FinTech', 1000, 87],
  ['Meesho', 'E-commerce', 1000, 89],
  ['Nykaa', 'BeautyTech', 1000, 88],
  ['Lenskart', 'RetailTech', 1000, 91],
  ['Zepto', 'Quick Commerce', 1000, 93],
  ['CRED', 'FinTech', 1000, 86],
  ['Groww', 'FinTech', 1000, 92],
  ['Razorpay', 'FinTech', 1000, 95],
  ['boAt', 'Electronics', 1000, 85],
  ['NVIDIA', 'AI Technology', 1000, 99],
  ['Meta', 'Social Media', 1000, 96],
  ['Jio', 'Telecom', 1000, 94],
  ['Ola Electric', 'Electric Vehicles', 1000, 82],
  ['Airbnb', 'TravelTech', 1000, 93]
];

const DEFAULT_TEAMS = Array.from({ length: 10 }, (_, i) => ({
  name: `Team ${i + 1}`,
  shortCode: `T${i + 1}`,
  colorIndex: i
}));

module.exports = { DEFAULT_PLAYERS, DEFAULT_TEAMS };
