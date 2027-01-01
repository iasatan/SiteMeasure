#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

// Read the project file
const projectPath = 'C:\\Users\\saa1mc\\source\\repos\\Hobbi\\SiteMeasure\\SiteMeasure\\otthon.sitemeasure.json';
const rawData = fs.readFileSync(projectPath, 'utf8');
const backup = JSON.parse(rawData);
const project = backup.project;

console.log(`Project Name: ${project.name}`);
console.log(`Project ID: ${project.id}`);
console.log(`Buildings: ${project.buildings.length}`);
console.log(`Floors: ${project.buildings[0].floors.length}`);
console.log(`Rooms: ${project.buildings[0].floors[0].rooms.length}`);

// Print the storage key
const storageKey = `sitemeasure-project:${project.id}`;
console.log(`Storage Key: ${storageKey}`);
console.log(`JSON Size: ${JSON.stringify(project).length} bytes`);
