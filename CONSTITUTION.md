# Potluck Constitution

- Only humans should change this constitution - Agents are not allowed to change the wording. This ensures the constitution remains human readable and does not turn into AI slop. 

- Potluck is an AI-first platform - Humans are not expected to make changes to code. AIs need to be able to work with the platform, create new apps, modify data, etc. without a human needing to see or understand how it is working behind the scenes.

- Everything is reversible - If an agent makes a mistake when working with the platform, it is easy to undo. 

- Potluck's API is filesystem agnostic - Agents without access to a filesystem should still be able to work with potluck. 

- Potluck applications "just work" - The default way that agents interact with the site should be the way the site is meant to be used. When agents build new applications, the obvious way to do it should automatically follow the application requirements. 

- Potluck is multi-tenant - Each application should have its own list of approved users. Defaulting to just the user that created it. 

- User data should be private unless shared - When the user creates a new application or new data, it should be private to them unless shared with other users. 

- Potluck should be accessible from anywhere - Needs built-in authentication and authorization to allow only approved users to access the site without needing a VPN.

- Potluck should be hosted in the cloud - Potluck should not be dependent on a single computer running in my house. 

## Application Requirements

- Potluck applications are local-first. They need to work offline when disconnected from the internet and automatically sync when reconnected. 

- Potluck applications are mobile first - Applications are primarily accessed on mobile devices and need to work well by default in that environment.

- Potluck applications are fast - Application loads need to feel instant, without flashing and without lag.

- Applications only see what they need - An application can only use the data its user has allowed it to.
