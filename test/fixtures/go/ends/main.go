// A call, and then an end of the process.
package main

import (
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

func call(name string) {
	response, err := http.Get(os.Getenv("ORIGIN") + "/json?case=" + name)
	if err != nil {
		fmt.Println(err)
		return
	}
	io.Copy(io.Discard, response.Body)
	response.Body.Close()
}

func main() {
	log.SetFlags(0)
	how := os.Args[1]
	began := time.Now()
	call(how)
	switch how {
	case "exit":
		os.Exit(3)
	case "fatal":
		log.Fatal("that was it")
	case "panics":
		panic("a bug of the app")
	case "in_a_goroutine":
		go os.Exit(4)
		select {}
	case "killed":
		syscall.Kill(os.Getpid(), syscall.SIGTERM)
		time.Sleep(time.Minute)
	case "graceful":
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
		fmt.Println("ready")
		fmt.Println(<-signals)
		call("last")
		os.Exit(5)
	case "at_once":
		go os.Exit(0)
		os.Exit(0)
	case "first":
		// The process has ended before the others get to it.
		go os.Exit(3)
		time.Sleep(50 * time.Millisecond)
		return
	case "meanwhile":
		go func() {
			time.Sleep(time.Millisecond)
			fmt.Println("too late")
		}()
		time.Sleep(200 * time.Microsecond)
		return
	case "signals":
		signals := make(chan os.Signal, 100)
		signal.Notify(signals)
		go func() {
			for one := range signals {
				if one != syscall.SIGURG {
					fmt.Println(one)
				}
			}
		}()
		for i := 0; i < 3; i++ {
			response, err := http.Get(os.Getenv("ORIGIN") + "/slow?times=5&case=signals")
			if err == nil {
				_, err = io.Copy(io.Discard, response.Body)
			}
			if err != nil {
				fmt.Println(err)
			}
		}
	case "quick":
		// How long the app was kept from its work.
		fmt.Fprintln(os.Stderr, time.Since(began).Milliseconds())
	case "many":
		var wait sync.WaitGroup
		for i := 0; i < 50; i++ {
			wait.Add(1)
			go func() {
				defer wait.Done()
				for i := 0; i < 20; i++ {
					call("many")
				}
			}()
		}
		wait.Wait()
		fmt.Fprintln(os.Stderr, time.Since(began).Milliseconds())
	}
	fmt.Println("end")
}
