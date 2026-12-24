# For a netbridge in a folder with a space in its name, which RUBYOPT can't have.
# That has `-rEnglish` in it then, and RUBYLIB has this folder. If a program
# takes out one of the two, the other does no harm: Ruby comes with an English.rb.
load File.expand_path('../_netbridge.rb', File.dirname(__FILE__))
