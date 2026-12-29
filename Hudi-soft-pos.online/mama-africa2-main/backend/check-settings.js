import mongoose from 'mongoose';

import dotenv from 'dotenv';
dotenv.config();
const MONGODB_URI = process.env.MONGODB_URI;

const userSchema = new mongoose.Schema({}, { strict: false, collection: 'users' });
const User = mongoose.model('User', userSchema);

const settingsSchema = new mongoose.Schema({}, { strict: false, collection: 'settings' });
const Setting = mongoose.model('Setting', settingsSchema);

async function run() {
  await mongoose.connect(MONGODB_URI);
  console.log('Connected!');

  const users = await User.find({});
  console.log('\n--- USERS ---');
  for (const u of users) {
    console.log(`Username: ${u.username || u.email}, Role: ${u.role}, Branch ID: ${u.branch}`);
  }

  const settings = await Setting.find({});
  console.log('\n--- SETTINGS ---');
  for (const s of settings) {
    console.log(`Setting ID: ${s._id}, Branch: ${s.branch}, Restaurant: ${s.restaurantName}`);
    console.log(`  zaad: "${s.zaad}", sahal: "${s.sahal}", edahab: "${s.edahab}", myCash: "${s.myCash}"`);
  }

  await mongoose.disconnect();
}

run().catch(console.error);
