// Health Tracker Backend
// Connects your Tier 1 app to Google Sheets + Claude API
// Deploy to Vercel or Railway (both have free tiers)

import express from 'express';
import cors from 'cors';
import { google } from 'googleapis';
import Anthropic from '@anthropic-ai/sdk';

const app = express();
app.use(express.json());
app.use(cors());

// Initialize Google Sheets client
const sheets = google.sheets('v4');

// Parse Google credentials from environment variable
const googleCredentials = JSON.parse(process.env.GOOGLE_SHEETS_JSON_KEY || '{}');

// Initialize Google auth
const auth = new google.auth.GoogleAuth({
  credentials: googleCredentials,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

// Initialize Anthropic client
const client = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// Get the Google Sheet ID from environment
const SHEET_ID = process.env.GOOGLE_SHEET_ID;

// ==================== HELPER FUNCTIONS ====================

async function appendToSheet(values) {
  try {
    const response = await sheets.spreadsheets.values.append({
      auth,
      spreadsheetId: SHEET_ID,
      range: 'Sheet1!A:F', // Columns: Date, Meals, Veggies, Steps, Strength, Sleep
      valueInputOption: 'USER_ENTERED',
      resource: {
        values: [values],
      },
    });
    return response.data;
  } catch (error) {
    console.error('Error appending to sheet:', error.message);
    throw error;
  }
}

async function getSheetData() {
  try {
    const response = await sheets.spreadsheets.values.get({
      auth,
      spreadsheetId: SHEET_ID,
      range:'Backend Data!A:F',
    });
    return response.data.values || [];
  } catch (error) {
    console.error('Error reading sheet:', error.message);
    throw error;
  }
}

async function generateInsights(data) {
  try {
    // Parse the data and calculate current metrics
    const recentData = data.slice(-8); // Last week + 1
    const totalMeals = recentData.reduce((sum, row) => {
      const veggieCount = row[2] ? parseInt(row[2].split('/')[0]) : 0;
      const totalCount = row[2] ? parseInt(row[2].split('/')[1]) : 0;
      return sum + totalCount;
    }, 0);

    const totalVeggies = recentData.reduce((sum, row) => {
      const veggieCount = row[2] ? parseInt(row[2].split('/')[0]) : 0;
      return sum + veggieCount;
    }, 0);

    const avgSteps = Math.round(
      recentData.reduce((sum, row) => sum + (parseInt(row[3]) || 0), 0) / recentData.length
    );

    const strengthDays = recentData.filter(row => row[4]?.toLowerCase() === 'yes').length;

    const avgSleep = (
      recentData.reduce((sum, row) => sum + (parseFloat(row[5]) || 0), 0) / recentData.length
    ).toFixed(2);

    // Create prompt for Claude
    const prompt = `User has been tracking their health for 9 months. Here's their past week of data:
${recentData.map((row, i) => `Day ${i + 1}: ${row[0]} - Meals: ${row[1]}, Veggies: ${row[2]}, Steps: ${row[3]}, Strength: ${row[4]}, Sleep: ${row[5]}h`).join('\n')}

Their goals are:
- 80% of meals with vegetables (currently: ${totalMeals > 0 ? ((totalVeggies / totalMeals) * 100).toFixed(0) : 0}%)
- 6,000 steps per day (currently: ${avgSteps} avg)
- 3x strength training per week (currently: ${strengthDays} days)
- 6.75 hours of sleep per night (currently: ${avgSleep} hrs)

Generate 3-5 bullet-point insights about their progress. Be specific, encouraging, and actionable. Format as JSON:
{
  "insights": ["insight 1", "insight 2", "insight 3"],
  "summary": "one sentence summary of overall progress"
}`;

    const message = await client.messages.create({
      model: 'claude-opus-4-20250805',
      max_tokens: 300,
      messages: [
        {
          role: 'user',
          content: prompt,
        },
      ],
    });

    // Parse Claude's response
    const responseText = message.content[0].type === 'text' ? message.content[0].text : '';
    
    // Extract JSON from response (Claude might wrap it in markdown)
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    const insights = jsonMatch ? JSON.parse(jsonMatch[0]) : { insights: ['Unable to generate insights'], summary: 'Try again soon' };
    
    return insights;
  } catch (error) {
    console.error('Error generating insights:', error.message);
    return { 
      insights: ['Error generating insights. Please try again.'], 
      summary: 'Check your API keys and try again.' 
    };
  }
}

// ==================== API ROUTES ====================

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Log a single entry
app.post('/api/log-entry', async (req, res) => {
  try {
    const { date, meals, steps, strength, sleep } = req.body;

    // Format meals for sheet
    const mealsStr = meals?.map(m => m.food).join('; ') || '';
    const veggieCount = meals?.filter(m => m.hasVeggie).length || 0;
    const totalMeals = meals?.length || 0;
    const veggieSummary = totalMeals > 0 ? `${veggieCount}/${totalMeals}` : '0/0';

    // Append to sheet
    const values = [
      date || new Date().toISOString().split('T')[0],
      mealsStr,
      veggieSummary,
      steps || 0,
      strength ? 'Yes' : 'No',
      sleep || 0,
    ];

    await appendToSheet(values);

    res.json({ 
      success: true, 
      message: 'Entry saved to Google Sheet',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error in /api/log-entry:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Generate insights from stored data
app.get('/api/generate-insights', async (req, res) => {
  try {
    const data = await getSheetData();
    
    if (data.length < 2) {
      return res.json({
        insights: ['Not enough data yet. Keep logging entries!'],
        summary: 'Log more days to see insights.'
      });
    }

    const insights = await generateInsights(data.slice(1)); // Skip header row
    
    res.json(insights);
  } catch (error) {
    console.error('Error in /api/generate-insights:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Get recent entries (for dashboard)
app.get('/api/entries', async (req, res) => {
  try {
    const data = await getSheetData();
    const recent = data.slice(-8).reverse(); // Last week
    
    res.json({
      success: true,
      entries: recent,
      count: recent.length,
    });
  } catch (error) {
    console.error('Error in /api/entries:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// ==================== START SERVER ====================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Health Tracker Backend running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
});

export default app;
